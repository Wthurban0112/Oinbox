import { useState, type FormEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Ellipsis, ExternalLink, Lock, Pencil, Plug, RefreshCw, Sparkles, Star, Trash2 } from 'lucide-react';
import { del, errorText, get, patch, post } from '../../lib/api';
import { num, timeAgo } from '../../lib/format';
import { useAction, useInvalidate } from '../../lib/hooks';
import { AI_PROVIDER_INFO, AI_PROVIDER_TYPES, type AiProviderType } from '../../../shared/constants';
import type { AiProviderInfo, AiProvidersOverview } from '../../lib/types';
import { Button, IconButton } from '../../components/ui/button';
import { Field, Input, PasswordInput, Select } from '../../components/ui/form';
import { Alert, Badge, Card, Meter, PageSpinner, StatusPill } from '../../components/ui/misc';
import { ConfirmDialog, Dialog, Menu, MenuItem, MenuSeparator } from '../../components/ui/overlay';

const AI_ACCENT: Record<AiProviderType, string> = {
  cloudflare: '#f6821f',
  openai: '#10a37f',
  anthropic: '#c96442',
  gemini: '#3b82f6',
  openrouter: '#6366f1',
  custom: '#475569',
};

const AI_MARK: Record<AiProviderType, string> = {
  cloudflare: 'CF',
  openai: 'OA',
  anthropic: 'AN',
  gemini: 'GM',
  openrouter: 'OR',
  custom: 'AI',
};

const AI_KEY_HELP: Record<AiProviderType, { href: string; text: string }> = {
  cloudflare: {
    href: 'https://developers.cloudflare.com/workers-ai/',
    text: 'Uses the Cloudflare Workers AI binding already attached to this Worker—no API key needed. Add a Workers AI entry here to customize its model, fallback order, or request caps.',
  },
  openai: {
    href: 'https://platform.openai.com/api-keys',
    text: 'Create an API key in OpenAI Platform → API Keys.',
  },
  anthropic: {
    href: 'https://console.anthropic.com/settings/keys',
    text: 'Create an API key in Anthropic Console → API Keys.',
  },
  gemini: {
    href: 'https://aistudio.google.com/apikey',
    text: 'Create an API key in Google AI Studio. Uses Gemini’s OpenAI-compatible chat completions endpoint.',
  },
  openrouter: {
    href: 'https://openrouter.ai/keys',
    text: 'Create an API key in OpenRouter to access Kimi, Claude, GPT, Llama, and free models from one endpoint.',
  },
  custom: {
    href: '',
    text: 'Connect any OpenAI-compatible API endpoint (Groq, DeepSeek, Together, Fireworks, LiteLLM, or a self-hosted gateway).',
  },
};

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return num(n);
}

function AiProviderMark({ type, size = 38 }: { type: AiProviderType; size?: number }) {
  return (
    <div
      className="flex shrink-0 items-center justify-center rounded-[9px] font-bold tracking-tight text-white"
      style={{ width: size, height: size, background: AI_ACCENT[type], fontSize: size * 0.34 }}
    >
      {AI_MARK[type]}
    </div>
  );
}

function AiUsageMeter({
  label,
  used,
  limit,
  tokens,
}: {
  label: string;
  used: number;
  limit: number | null;
  tokens: number;
}) {
  return (
    <>
      <div className="flex items-baseline gap-2 text-[12.5px]">
        <span className="flex-1 text-muted">{label}</span>
        <span className="tabular-nums">
          <b className="font-semibold">{num(used)}</b>
          <span className="text-faint"> / {limit !== null ? num(limit) : 'no cap'}</span>
          <span className="ml-1.5 text-[11px] text-faint">({formatTokens(tokens)} tok)</span>
        </span>
      </div>
      {limit !== null && <Meter value={used} max={limit} />}
    </>
  );
}

const encryptedFooter: ReactNode = (
  <>
    <Lock className="h-[13px] w-[13px]" />
    Encrypted at rest
  </>
);

export function AiProvidersSection() {
  const q = useQuery({ queryKey: ['admin', 'ai-providers'], queryFn: () => get<AiProvidersOverview>('/admin/ai-providers') });
  const [connect, setConnect] = useState<AiProviderType | null>(null);
  const invalidate = useInvalidate();
  const refresh = () => invalidate(['admin', 'ai-providers'], ['admin', 'settings'], ['ai-status']);

  const providers = q.data?.providers ?? [];
  const builtIn = q.data?.builtIn;
  const hasExplicitCloudflare = providers.some((p) => p.type === 'cloudflare');

  return (
    <section id="ai" className="flex flex-col gap-3">
      <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <h2 className="text-sm font-semibold">AI providers</h2>
        <p className="text-[12.5px] text-muted text-pretty">
          Workers AI is built in with no key needed; connect OpenAI, Anthropic, Gemini, OpenRouter or any custom OpenAI-compatible API. Tried in fallback order when one hits its cap or fails.
        </p>
      </div>

      {q.isLoading ? (
        <PageSpinner />
      ) : (
        <>
          {/* Built-in Workers AI card when no custom Cloudflare row has been added */}
          {builtIn && !hasExplicitCloudflare && (
            <Card>
              <div className="flex flex-wrap items-center gap-4 px-5 py-4">
                <AiProviderMark type="cloudflare" />
                <div className="min-w-48 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold">Cloudflare Workers AI (built-in)</span>
                    <StatusPill tone={builtIn.available ? 'success' : 'warning'}>{builtIn.available ? 'Connected' : 'Not bound'}</StatusPill>
                    {builtIn.isDefault && (
                      <Badge tone="primary">
                        <Star /> Default
                      </Badge>
                    )}
                  </div>
                  <div className="mt-0.5 text-xs text-muted">
                    Model: <span className="font-mono text-fg">{builtIn.model}</span> · Native binding, zero API key required
                  </div>
                </div>
                <div className="flex w-full flex-col gap-1.5 sm:w-64">
                  <AiUsageMeter label="Today" used={builtIn.usedToday} limit={null} tokens={builtIn.tokensToday} />
                  <AiUsageMeter label="This month" used={builtIn.usedMonth} limit={null} tokens={builtIn.tokensMonth} />
                </div>
                <Button size="xs" icon={<Sparkles className="h-3.5 w-3.5" />} onClick={() => setConnect('cloudflare')}>
                  Model &amp; limits
                </Button>
              </div>
            </Card>
          )}

          {providers.map((p) => (
            <AiProviderCard key={p.id} provider={p} onChanged={refresh} />
          ))}
        </>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {AI_PROVIDER_TYPES.map((t) => {
          const info = AI_PROVIDER_INFO[t];
          const connected = t === 'cloudflare' ? Boolean(builtIn?.available || providers.some((p) => p.type === 'cloudflare')) : providers.some((p) => p.type === t);
          return (
            <button
              key={t}
              type="button"
              onClick={() => setConnect(t)}
              className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-4 text-left shadow-card transition-colors hover:border-border-strong"
            >
              <div className="flex w-full items-center gap-3">
                <AiProviderMark type={t} />
                <div className="min-w-0 flex-1 leading-snug">
                  <div className="text-sm font-semibold">{info.label}</div>
                  <div className="text-xs text-muted">{info.freeTier}</div>
                </div>
              </div>
              <div className="mt-auto flex w-full items-center justify-between gap-2">
                <StatusPill tone={connected ? 'success' : 'neutral'}>{connected ? 'Connected' : 'Not connected'}</StatusPill>
                <span className="flex h-7 items-center gap-1.5 rounded-[7px] border border-border px-2.5 text-[12.5px] font-medium whitespace-nowrap shadow-card">
                  <Plug className="h-3.5 w-3.5" />
                  {connected ? (t === 'cloudflare' && !hasExplicitCloudflare ? 'Customize' : 'Add another') : 'Connect'}
                </span>
              </div>
            </button>
          );
        })}
      </div>

      {connect && (
        <ConnectAiDialog
          type={connect}
          onClose={() => setConnect(null)}
          onConnected={() => {
            setConnect(null);
            refresh();
          }}
        />
      )}
    </section>
  );
}

function AiProviderCard({ provider: p, onChanged }: { provider: AiProviderInfo; onChanged: () => void }) {
  const { run, busy } = useAction();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-4 px-5 py-4">
        <AiProviderMark type={p.type} />
        <div className="min-w-48 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">{p.name}</span>
            <StatusPill tone={p.status === 'connected' ? 'success' : p.status === 'error' ? 'danger' : 'neutral'}>
              {p.status === 'connected' ? 'Connected' : p.status === 'error' ? 'Error' : 'Not checked'}
            </StatusPill>
            {p.isDefault && (
              <Badge tone="primary">
                <Star /> Default
              </Badge>
            )}
          </div>
          <div className="mt-0.5 text-xs text-muted">
            Model: <span className="font-mono text-fg">{p.model}</span> · Fallback order {p.priority}
            {p.config.baseUrl ? ` · ${p.config.baseUrl}` : ''}
            {p.config.apiKey ? ` · key ${p.config.apiKey}` : ''}
            {p.checkedAt ? ` · checked ${timeAgo(p.checkedAt)}` : ''}
          </div>
          {p.lastError && <div className="mt-1 text-xs text-danger">{p.lastError}</div>}
        </div>
        <div className="flex w-full flex-col gap-1.5 sm:w-64">
          <AiUsageMeter label="Today" used={p.usedToday} limit={p.dailyLimit} tokens={p.tokensToday} />
          <div className="mt-0.5 flex flex-col gap-1.5">
            <AiUsageMeter label="This month" used={p.usedMonth} limit={p.monthlyLimit} tokens={p.tokensMonth} />
          </div>
        </div>
        <Menu className="w-[240px]" trigger={({ onClick }) => <IconButton label="AI provider actions" onClick={onClick} icon={<Ellipsis />} />}>
          <MenuItem
            icon={<RefreshCw />}
            onClick={() =>
              run(
                'test',
                async () => {
                  const r = await post<{ ok: boolean; message: string }>(`/admin/ai-providers/${p.id}/test`);
                  onChanged();
                  if (!r.ok) throw new Error(r.message);
                },
                'Connection works',
              )
            }
          >
            Test connection
          </MenuItem>
          {!p.isDefault && (
            <MenuItem icon={<Star />} onClick={() => run('default', () => patch(`/admin/ai-providers/${p.id}`, { isDefault: true }).then(onChanged), 'Default AI provider changed')}>
              Make default
            </MenuItem>
          )}
          <MenuItem icon={<Pencil />} onClick={() => setEditing(true)}>
            Edit model, limits &amp; key
          </MenuItem>
          <MenuSeparator />
          <MenuItem icon={<Trash2 />} danger onClick={() => setRemoving(true)}>
            Remove
          </MenuItem>
        </Menu>
      </div>

      {editing && (
        <EditAiDialog
          provider={p}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            onChanged();
          }}
        />
      )}

      <ConfirmDialog
        open={removing}
        danger
        icon={<Trash2 />}
        onClose={() => setRemoving(false)}
        title={`Remove ${p.name}?`}
        confirmLabel="Remove"
        loading={busy === 'remove'}
        onConfirm={() =>
          run(
            'remove',
            () =>
              del(`/admin/ai-providers/${p.id}`).then(() => {
                setRemoving(false);
                onChanged();
              }),
            'AI provider removed',
          )
        }
      >
        OpenInbox will stop using this AI provider and remove its encrypted credentials and usage counters.
      </ConfirmDialog>
    </Card>
  );
}

const PROVIDER_MODEL_PRESETS: Record<AiProviderType, { value: string; label: string }[]> = {
  cloudflare: [
    { value: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', label: 'Llama 3.3 70B Fast (Recommended · Free tier)' },
    { value: '@cf/zai-org/glm-5.3-flash', label: 'GLM 5.3 Flash' },
    { value: '@cf/meta/llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout 17B' },
    { value: '@cf/qwen/qwen3-30b-a3b-fp8', label: 'Qwen 3 30B' },
    { value: '@cf/google/gemma-4-26b-a4b-it', label: 'Gemma 4 26B' },
    { value: '@cf/meta/llama-3.1-8b-instruct-fp8', label: 'Llama 3.1 8B FP8 (Lowest neurons)' },
  ],
  openai: [
    { value: 'gpt-4o-mini', label: 'GPT-4o mini' },
    { value: 'gpt-4o', label: 'GPT-4o' },
    { value: 'gpt-4.1-mini', label: 'GPT-4.1 mini' },
    { value: 'gpt-4.1', label: 'GPT-4.1' },
  ],
  anthropic: [
    { value: 'claude-3-5-haiku-latest', label: 'Claude 3.5 Haiku' },
    { value: 'claude-sonnet-4-20250514', label: 'Claude Sonnet 4' },
    { value: 'claude-3-7-sonnet-latest', label: 'Claude 3.7 Sonnet' },
  ],
  gemini: [
    { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { value: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash' },
  ],
  openrouter: [
    { value: 'openai/gpt-4o-mini', label: 'OpenAI GPT-4o mini' },
    { value: 'anthropic/claude-sonnet-4', label: 'Anthropic Claude Sonnet 4' },
    { value: 'google/gemini-2.5-flash', label: 'Google Gemini 2.5 Flash' },
    { value: 'meta-llama/llama-3.3-70b-instruct', label: 'Meta Llama 3.3 70B' },
  ],
  custom: [],
};

function ModelPicker({ type, value, onChange }: { type: AiProviderType; value: string; onChange: (v: string) => void }) {
  const presets = PROVIDER_MODEL_PRESETS[type];
  const [customMode, setCustomMode] = useState(() => presets.length === 0 || !presets.some((p) => p.value === value));

  if (!presets.length) {
    return (
      <Field label="Model ID" className="sm:col-span-2">
        <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder={AI_PROVIDER_INFO[type].defaultModel} className="font-mono text-[13px]" required />
      </Field>
    );
  }

  const selectValue = customMode ? '__custom__' : presets.some((p) => p.value === value) ? value : '__custom__';

  return (
    <>
      <Field label="Model" className={customMode ? undefined : 'sm:col-span-2'}>
        <Select
          value={selectValue}
          onChange={(e) => {
            const v = e.target.value;
            if (v === '__custom__') {
              setCustomMode(true);
            } else {
              setCustomMode(false);
              onChange(v);
            }
          }}
        >
          {presets.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
          <option value="__custom__">Custom model ID…</option>
        </Select>
      </Field>
      {customMode && (
        <Field label="Custom model ID">
          <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder={AI_PROVIDER_INFO[type].defaultModel} className="font-mono text-[13px]" required />
        </Field>
      )}
    </>
  );
}

function ConnectAiDialog({ type, onClose, onConnected }: { type: AiProviderType; onClose: () => void; onConnected: () => void }) {
  const info = AI_PROVIDER_INFO[type];
  const [name, setName] = useState(info.label);
  const [model, setModel] = useState(info.defaultModel);
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(info.defaultBaseUrl);
  const [daily, setDaily] = useState('');
  const [monthly, setMonthly] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const config: Record<string, unknown> = {};
      if (type !== 'cloudflare') {
        if (apiKey.trim()) config.apiKey = apiKey.trim();
        if (baseUrl.trim()) config.baseUrl = baseUrl.trim();
      }
      await post('/admin/ai-providers', {
        type,
        name: name.trim() || info.label,
        model: model.trim() || info.defaultModel,
        config,
        dailyLimit: daily ? Number(daily) : null,
        monthlyLimit: monthly ? Number(monthly) : null,
      });
      onConnected();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Connect ${info.label}`}
      description={type === 'custom' ? 'Any OpenAI-compatible chat completions API.' : `Default model: ${info.defaultModel}`}
      footerStart={type !== 'cloudflare' ? encryptedFooter : undefined}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="connect-ai-provider" loading={busy}>
            Test &amp; connect
          </Button>
        </>
      }
    >
      <form id="connect-ai-provider" onSubmit={submit} className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <p className="text-[13px] text-muted text-pretty">
          {AI_KEY_HELP[type].text}{' '}
          {AI_KEY_HELP[type].href && (
            <a href={AI_KEY_HELP[type].href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 font-medium text-primary-text hover:underline">
              Open <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </p>
        <div className="grid gap-3.5 sm:grid-cols-2">
          <Field label="Display name" className="sm:col-span-2">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={info.label} required />
          </Field>
          <ModelPicker type={type} value={model} onChange={setModel} />
          {type === 'custom' && (
            <Field label="Base URL" className="sm:col-span-2" hint="OpenAI-compatible base URL (OpenInbox appends /chat/completions).">
              <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.groq.com/openai/v1" className="font-mono text-[13px]" required />
            </Field>
          )}
          {type !== 'cloudflare' && (
            <Field label={info.needsKey ? 'API key' : 'API key (optional)'} className="sm:col-span-2">
              <PasswordInput value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={type === 'openai' ? 'sk-...' : type === 'anthropic' ? 'sk-ant-...' : ''} required={info.needsKey} />
            </Field>
          )}
          <Field label="Daily request limit">
            <Input type="number" min={0} value={daily} onChange={(e) => setDaily(e.target.value)} placeholder="No cap" />
          </Field>
          <Field label="Monthly request limit">
            <Input type="number" min={0} value={monthly} onChange={(e) => setMonthly(e.target.value)} placeholder="No cap" />
          </Field>
          <p className="-mt-1.5 text-xs text-muted sm:col-span-2">Leave limits empty for no cap. When a limit is reached, OpenInbox falls back to the next provider.</p>
        </div>
      </form>
    </Dialog>
  );
}

function EditAiDialog({ provider: p, onClose, onSaved }: { provider: AiProviderInfo; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(p.name);
  const [model, setModel] = useState(p.model);
  const [daily, setDaily] = useState(p.dailyLimit?.toString() ?? '');
  const [monthly, setMonthly] = useState(p.monthlyLimit?.toString() ?? '');
  const [priority, setPriority] = useState(String(p.priority));
  const [apiKey, setApiKey] = useState(p.config.apiKey ?? '');
  const [baseUrl, setBaseUrl] = useState(p.config.baseUrl ?? AI_PROVIDER_INFO[p.type].defaultBaseUrl);
  const { run, busy } = useAction();

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Edit ${p.name}`}
      footerStart={p.type !== 'cloudflare' ? encryptedFooter : undefined}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            loading={!!busy}
            onClick={() =>
              run(
                'save',
                async () => {
                  await patch(`/admin/ai-providers/${p.id}`, {
                    name,
                    model,
                    dailyLimit: daily ? Number(daily) : null,
                    monthlyLimit: monthly ? Number(monthly) : null,
                    priority: Number(priority) || 0,
                    ...(p.type !== 'cloudflare' ? { config: { apiKey, baseUrl } } : {}),
                  });
                  onSaved();
                },
                'AI provider saved',
              )
            }
          >
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" className="sm:col-span-2">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <ModelPicker type={p.type} value={model} onChange={setModel} />
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Daily limit">
            <Input type="number" min={0} value={daily} onChange={(e) => setDaily(e.target.value)} placeholder="No cap" />
          </Field>
          <Field label="Monthly limit">
            <Input type="number" min={0} value={monthly} onChange={(e) => setMonthly(e.target.value)} placeholder="No cap" />
          </Field>
          <Field label="Fallback order" hint="Lower goes first.">
            <Input type="number" min={0} value={priority} onChange={(e) => setPriority(e.target.value)} />
          </Field>
        </div>
        {p.type !== 'cloudflare' && (
          <div className="space-y-3 rounded-[10px] border border-border p-3.5">
            <div className="text-xs font-medium text-muted">Credentials (leave masked key as-is to keep it)</div>
            <Field label="API key">
              <Input value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
            </Field>
            <Field label="Base URL">
              <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} className="font-mono text-[13px]" />
            </Field>
          </div>
        )}
      </div>
    </Dialog>
  );
}
