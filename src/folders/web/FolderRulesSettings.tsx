// Auto-Routing Folder Rules settings UI (Mail Settings -> Folder Rules).
// Deterministic, 0-neuron inbox filing rules with priority ordering, active toggles,
// and one-click "Run Rules Now" for existing unfiled Inbox threads.
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  Folder,
  FolderPlus,
  Pencil,
  Play,
  Plus,
  Route,
  Trash2,
} from 'lucide-react';
import { del, errorText, get, patch, post } from '../../web/lib/api';
import { useAction, useInvalidate } from '../../web/lib/hooks';
import type { Mailbox } from '../../web/lib/types';
import { Button } from '../../web/components/ui/button';
import { Checkbox, Field, Input, Select, Switch } from '../../web/components/ui/form';
import { Alert, Badge, Card, CardHeader, EmptyState, PageSpinner } from '../../web/components/ui/misc';
import { Dialog, useToast } from '../../web/components/ui/overlay';
import { resolveBrandIdentity } from '../../crm/web/BrandBadge';
import type {
  CustomFolder,
  FolderRoutingRule,
  RuleMatchField,
  RuleMatchOperator,
  RunFolderRulesResult,
} from '../types';
import { FolderDialog } from './FolderDialog';
import { useCustomFolders } from './useFolders';

const FIELD_LABELS: Record<RuleMatchField, string> = {
  sender_email: 'Sender Email',
  sender_domain: 'Sender Domain',
  subject: 'Subject',
  body_or_subject: 'Subject or Body',
};

const OPERATOR_LABELS: Record<RuleMatchOperator, string> = {
  contains: 'contains',
  equals: 'equals',
  ends_with: 'ends with',
};

interface RuleDraft {
  id?: string;
  name: string;
  mailboxId: string; // 'all' or numeric string
  folderId: string;
  matchField: RuleMatchField;
  matchOperator: RuleMatchOperator;
  matchValue: string;
  markAsRead: boolean;
  isActive: boolean;
}

export function FolderRulesSettings({ box, mailboxes }: { box: Mailbox; mailboxes: Mailbox[] }) {
  const [params, setParams] = useSearchParams();
  const qc = useQueryClient();
  const toast = useToast();
  const { run, busy } = useAction();
  const invalidate = useInvalidate();

  const rulesQ = useQuery({
    queryKey: ['folder-rules'],
    queryFn: () => get<{ rules: FolderRoutingRule[] }>('/folders/rules').then((r) => r.rules),
  });
  const foldersQ = useCustomFolders();

  const [editing, setEditing] = useState<RuleDraft | null>(null);
  const [runningNow, setRunningNow] = useState(false);
  const [createFolderOpen, setCreateFolderOpen] = useState(false);

  const allFolders = foldersQ.data ?? [];
  const rules = rulesQ.data ?? [];
  const mailboxById = useMemo(() => new Map(mailboxes.map((m) => [String(m.id), m])), [mailboxes]);

  const compatibleFolders = useMemo(() => {
    if (!editing) return allFolders;
    if (editing.mailboxId === 'all') {
      return allFolders.filter((f) => f.mailboxId === null);
    }
    return allFolders.filter((f) => f.mailboxId === null || f.mailboxId === editing.mailboxId);
  }, [allFolders, editing]);

  const openNewRule = (preselectedFolder?: CustomFolder) => {
    const scopeId = preselectedFolder
      ? (preselectedFolder.mailboxId ?? 'all')
      : String(box.id);
    const candidates =
      scopeId === 'all'
        ? allFolders.filter((f) => f.mailboxId === null)
        : allFolders.filter((f) => f.mailboxId === null || f.mailboxId === scopeId);
    const defaultFolder = preselectedFolder ?? candidates[0] ?? allFolders[0];
    setEditing({
      name: preselectedFolder ? `Route to ${preselectedFolder.name}` : '',
      mailboxId: defaultFolder?.mailboxId ?? scopeId,
      folderId: defaultFolder?.id ?? '',
      matchField: 'sender_domain',
      matchOperator: 'contains',
      matchValue: '',
      markAsRead: false,
      isActive: true,
    });
  };

  // Support quick "Create Rule" shortcut from the left sidebar (?folder=<id>).
  const presetFolderId = params.get('folder');
  useEffect(() => {
    if (!presetFolderId || foldersQ.isLoading) return;
    const match = allFolders.find((f) => f.id === presetFolderId);
    openNewRule(match);
    const next = new URLSearchParams(params);
    next.delete('folder');
    setParams(next, { replace: true });
  }, [presetFolderId, foldersQ.isLoading]);

  if (rulesQ.isLoading || foldersQ.isLoading) return <PageSpinner />;

  const saveRule = () => {
    if (!editing) return;
    const payload = {
      name: editing.name.trim(),
      mailboxId: editing.mailboxId === 'all' ? null : Number(editing.mailboxId),
      folderId: editing.folderId,
      matchField: editing.matchField,
      matchOperator: editing.matchOperator,
      matchValue: editing.matchValue.trim(),
      markAsRead: editing.markAsRead,
      isActive: editing.isActive,
    };
    const op = editing.id
      ? () => patch(`/folders/rules/${encodeURIComponent(editing.id!)}`, payload)
      : () => post('/folders/rules', payload);
    run(
      'save-rule',
      () =>
        op().then(() => {
          invalidate(['folder-rules']);
          setEditing(null);
        }),
      editing.id ? 'Rule updated' : 'Rule created',
    );
  };

  const toggleRule = (rule: FolderRoutingRule, next: boolean) => {
    run(
      `toggle-${rule.id}`,
      () =>
        patch(`/folders/rules/${encodeURIComponent(rule.id)}`, { isActive: next }).then(() =>
          invalidate(['folder-rules']),
        ),
      next ? 'Rule enabled' : 'Rule paused',
    );
  };

  const deleteRule = (rule: FolderRoutingRule) => {
    run(
      `del-${rule.id}`,
      () =>
        del(`/folders/rules/${encodeURIComponent(rule.id)}`).then(() =>
          invalidate(['folder-rules']),
        ),
      'Rule deleted',
    );
  };

  const movePriority = (index: number, delta: -1 | 1) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= rules.length) return;
    const a = rules[index];
    const b = rules[targetIdx];
    const nextA = targetIdx;
    const nextB = index;
    run(
      `move-${a.id}`,
      async () => {
        await Promise.all([
          patch(`/folders/rules/${encodeURIComponent(a.id)}`, { priority: nextA }),
          patch(`/folders/rules/${encodeURIComponent(b.id)}`, { priority: nextB }),
        ]);
        invalidate(['folder-rules']);
      },
      'Rule priority updated',
    );
  };

  const handleRunNow = async () => {
    setRunningNow(true);
    try {
      const res = await post<RunFolderRulesResult>('/folders/rules/run', {});
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['folders'] }),
        qc.invalidateQueries({ queryKey: ['threads'] }),
        qc.invalidateQueries({ queryKey: ['mailboxes'] }),
      ]);
      if (res.filed > 0) {
        toast.success(
          `Filed ${res.filed} thread${res.filed === 1 ? '' : 's'} into folders${res.markedRead > 0 ? ` (${res.markedRead} marked read)` : ''}`,
        );
      } else {
        toast.info(`Scanned ${res.scanned} unfiled inbox thread${res.scanned === 1 ? '' : 's'} — no new matches.`);
      }
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setRunningNow(false);
    }
  };

  const activeCount = rules.filter((r) => r.isActive).length;

  return (
    <div className="space-y-4">
      <Alert tone="neutral">
        <strong>Zero AI neuron cost:</strong> Folder rules run deterministically on inbound mail in priority order (first match wins). Existing Labels, AI auto-drafting, CRM history, and Activity Center logs keep working normally, and unmatched emails stay in your main Inbox.
      </Alert>

      <Card>
        <CardHeader
          icon={<Route className="h-5 w-5" />}
          title="Auto-Routing Folder Rules"
          description={`${activeCount} active rule${activeCount === 1 ? '' : 's'} · evaluated top-to-bottom on incoming mail`}
          action={
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                icon={<Play className="h-3.5 w-3.5" />}
                loading={runningNow}
                disabled={activeCount === 0}
                onClick={() => void handleRunNow()}
              >
                Run Rules Now
              </Button>
              <Button variant="primary" size="sm" icon={<Plus />} onClick={() => openNewRule()}>
                New Rule
              </Button>
            </div>
          }
        />

        {rules.length === 0 ? (
          <EmptyState title="No auto-routing rules yet">
            Automatically file client invoices, receipts, or vendor updates straight into your custom folders as soon as they arrive.
          </EmptyState>
        ) : (
          <div className="divide-y divide-border">
            {rules.map((r, idx) => {
              const scopeBox = r.mailboxId ? mailboxById.get(r.mailboxId) : null;
              const scopeLabel = scopeBox ? resolveBrandIdentity(scopeBox).label : 'All Mailboxes';
              return (
                <div key={r.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <div className="flex shrink-0 flex-col items-center gap-0.5 pt-0.5">
                      <button
                        type="button"
                        disabled={idx === 0 || busy === `move-${r.id}`}
                        onClick={() => movePriority(idx, -1)}
                        aria-label={`Move ${r.name} up`}
                        className="grid h-5 w-5 place-items-center rounded text-faint hover:bg-surface-2 hover:text-fg disabled:opacity-30"
                      >
                        <ArrowUp className="h-3 w-3" />
                      </button>
                      <span className="font-mono text-[10px] text-faint">#{idx + 1}</span>
                      <button
                        type="button"
                        disabled={idx === rules.length - 1 || busy === `move-${r.id}`}
                        onClick={() => movePriority(idx, 1)}
                        aria-label={`Move ${r.name} down`}
                        className="grid h-5 w-5 place-items-center rounded text-faint hover:bg-surface-2 hover:text-fg disabled:opacity-30"
                      >
                        <ArrowDown className="h-3 w-3" />
                      </button>
                    </div>
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13.5px] font-semibold text-fg">{r.name}</span>
                        <Badge tone={r.isActive ? 'success' : 'neutral'}>{r.isActive ? 'Active' : 'Paused'}</Badge>
                        <Badge>{scopeLabel}</Badge>
                        {r.markAsRead && <Badge tone="primary">Auto-mark read</Badge>}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                        <span>If</span>
                        <span className="rounded bg-surface-2 px-1.5 py-0.5 font-medium text-fg">
                          {FIELD_LABELS[r.matchField]}
                        </span>
                        <span>{OPERATOR_LABELS[r.matchOperator]}</span>
                        <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11.5px] text-fg">
                          {r.matchValue}
                        </span>
                        <span>→ file in</span>
                        <span className="inline-flex items-center gap-1 rounded-md border border-border bg-bg px-1.5 py-0.5 font-medium text-fg">
                          <Folder className="h-3 w-3" style={{ color: r.folderColor || '#64748b' }} />
                          {r.folderName || 'Folder'}
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Switch
                      checked={r.isActive}
                      onChange={(v) => toggleRule(r, v)}
                      disabled={busy === `toggle-${r.id}`}
                      label={`Toggle ${r.name}`}
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<Pencil />}
                      onClick={() =>
                        setEditing({
                          id: r.id,
                          name: r.name,
                          mailboxId: r.mailboxId ?? 'all',
                          folderId: r.folderId,
                          matchField: r.matchField,
                          matchOperator: r.matchOperator,
                          matchValue: r.matchValue,
                          markAsRead: r.markAsRead,
                          isActive: r.isActive,
                        })
                      }
                    >
                      Edit
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<Trash2 />}
                      loading={busy === `del-${r.id}`}
                      onClick={() => deleteRule(r)}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <Dialog
        open={!!editing}
        onClose={() => setEditing(null)}
        title={editing?.id ? 'Edit folder rule' : 'New folder rule'}
        description="Matching incoming emails will be filed straight into the selected custom folder."
        footer={
          <>
            <Button onClick={() => setEditing(null)}>Cancel</Button>
            <Button
              variant="primary"
              loading={busy === 'save-rule'}
              disabled={!editing?.name.trim() || !editing?.matchValue.trim() || !editing?.folderId}
              onClick={saveRule}
            >
              {editing?.id ? 'Save changes' : 'Create rule'}
            </Button>
          </>
        }
      >
        {editing && (
          <div className="space-y-4">
            <Field label="Rule Name" hint="e.g. Client Invoices, Stripe Receipts, Vendor Updates">
              <Input
                value={editing.name}
                maxLength={80}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                placeholder="Client Invoices"
              />
            </Field>

            <Field label="Business Mailbox Scope">
              <Select
                value={editing.mailboxId}
                onChange={(e) => {
                  const nextScope = e.target.value;
                  const nextCompatible =
                    nextScope === 'all'
                      ? allFolders.filter((f) => f.mailboxId === null)
                      : allFolders.filter((f) => f.mailboxId === null || f.mailboxId === nextScope);
                  const stillValid = nextCompatible.some((f) => f.id === editing.folderId);
                  setEditing({
                    ...editing,
                    mailboxId: nextScope,
                    folderId: stillValid ? editing.folderId : (nextCompatible[0]?.id ?? ''),
                  });
                }}
              >
                <option value="all">All Mailboxes</option>
                {mailboxes.map((m) => {
                  const brand = resolveBrandIdentity(m);
                  return (
                    <option key={m.id} value={String(m.id)}>
                      {m.brandLabel?.trim() ? `${brand.label} (${m.address})` : m.address}
                    </option>
                  );
                })}
              </Select>
            </Field>

            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Match Field">
                <Select
                  value={editing.matchField}
                  onChange={(e) => setEditing({ ...editing, matchField: e.target.value as RuleMatchField })}
                >
                  <option value="sender_email">Sender Email</option>
                  <option value="sender_domain">Sender Domain</option>
                  <option value="subject">Subject</option>
                  <option value="body_or_subject">Subject / Body</option>
                </Select>
              </Field>
              <Field label="Operator">
                <Select
                  value={editing.matchOperator}
                  onChange={(e) => setEditing({ ...editing, matchOperator: e.target.value as RuleMatchOperator })}
                >
                  <option value="contains">contains</option>
                  <option value="equals">equals</option>
                  <option value="ends_with">ends with</option>
                </Select>
              </Field>
            </div>

            <Field
              label="Match Value"
              hint="Case-insensitive text, e.g. @stripe.com, billing@vendor.com, or invoice."
            >
              <Input
                value={editing.matchValue}
                maxLength={200}
                onChange={(e) => setEditing({ ...editing, matchValue: e.target.value })}
                placeholder="@stripe.com"
              />
            </Field>

            <Field label="Target Custom Folder">
              {compatibleFolders.length === 0 ? (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-2/60 px-3 py-2 text-xs text-muted">
                  <span>
                    No custom folders exist for{' '}
                    {editing.mailboxId === 'all' ? 'All Mailboxes (global)' : 'this mailbox'} yet.
                  </span>
                  <Button
                    size="xs"
                    variant="primary"
                    icon={<FolderPlus className="h-3.5 w-3.5" />}
                    onClick={() => setCreateFolderOpen(true)}
                  >
                    Create Folder
                  </Button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <Select
                    className="flex-1"
                    value={editing.folderId}
                    onChange={(e) => setEditing({ ...editing, folderId: e.target.value })}
                  >
                    {compatibleFolders.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                        {f.mailboxId === null ? ' (Global)' : ''}
                      </option>
                    ))}
                  </Select>
                  <Button
                    size="sm"
                    icon={<FolderPlus className="h-3.5 w-3.5" />}
                    onClick={() => setCreateFolderOpen(true)}
                  >
                    New
                  </Button>
                </div>
              )}
            </Field>

            <Checkbox
              checked={editing.markAsRead}
              onChange={(checked) => setEditing({ ...editing, markAsRead: checked })}
              label="Mark as read automatically"
              hint="Ideal for receipts, automated alerts, and newsletters."
            />
          </div>
        )}
      </Dialog>

      <FolderDialog
        open={createFolderOpen}
        onClose={() => setCreateFolderOpen(false)}
        mailboxId={editing && editing.mailboxId !== 'all' ? Number(editing.mailboxId) : null}
        mailboxLabel={
          editing && editing.mailboxId !== 'all'
            ? (() => {
                const m = mailboxById.get(editing.mailboxId);
                return m ? resolveBrandIdentity(m).label : undefined;
              })()
            : undefined
        }
        onCreated={(created) => {
          setEditing((prev) => (prev ? { ...prev, folderId: created.id } : prev));
        }}
      />
    </div>
  );
}
