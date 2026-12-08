// Per-Business AI Knowledge Base settings UI (Mail Settings -> Knowledge Base).
// Lets users create, edit, delete, and toggle structured FAQ/pricing/policy snippets per mailbox.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BookOpen, Pencil, Plus, Trash2 } from 'lucide-react';
import { del, get, patch, post } from '../../web/lib/api';
import { useAction, useInvalidate } from '../../web/lib/hooks';
import type { Mailbox } from '../../web/lib/types';
import { Button } from '../../web/components/ui/button';
import { Field, Input, Switch, Textarea } from '../../web/components/ui/form';
import { Alert, Badge, Card, CardHeader, EmptyState, PageSpinner } from '../../web/components/ui/misc';
import { Dialog } from '../../web/components/ui/overlay';
import type { KnowledgeSnippet } from '../types';

const MAX_CONTENT_CHARS = 1500;

interface SnippetDraft {
  id?: string;
  title: string;
  keywords: string;
  content: string;
  isActive: boolean;
}

const EMPTY_DRAFT: SnippetDraft = {
  title: '',
  keywords: '',
  content: '',
  isActive: true,
};

export function KnowledgeBaseSettings({ box }: { box: Mailbox }) {
  const q = useQuery({
    queryKey: ['knowledge-snippets', box.id],
    queryFn: () => get<{ snippets: KnowledgeSnippet[] }>(`/mailboxes/${box.id}/knowledge`).then((r) => r.snippets),
  });
  const { run, busy } = useAction();
  const invalidate = useInvalidate();

  const [editing, setEditing] = useState<SnippetDraft | null>(null);

  if (q.isLoading) return <PageSpinner />;
  const snippets = q.data ?? [];
  const activeCount = snippets.filter((s) => s.isActive).length;

  const saveSnippet = () => {
    if (!editing) return;
    const payload = {
      title: editing.title.trim(),
      keywords: editing.keywords.trim(),
      content: editing.content.trim().slice(0, MAX_CONTENT_CHARS),
      isActive: editing.isActive,
    };
    const op = editing.id
      ? () => patch(`/knowledge/${encodeURIComponent(editing.id!)}`, payload)
      : () => post(`/mailboxes/${box.id}/knowledge`, payload);
    run(
      'save-snippet',
      () =>
        op().then(() => {
          invalidate(['knowledge-snippets', box.id]);
          setEditing(null);
        }),
      editing.id ? 'Snippet updated' : 'Snippet added',
    );
  };

  const toggleActive = (s: KnowledgeSnippet, next: boolean) => {
    run(
      `toggle-${s.id}`,
      () =>
        patch(`/knowledge/${encodeURIComponent(s.id)}`, { isActive: next }).then(() =>
          invalidate(['knowledge-snippets', box.id]),
        ),
      next ? 'Snippet enabled' : 'Snippet paused',
    );
  };

  const removeSnippet = (s: KnowledgeSnippet) => {
    run(
      `del-${s.id}`,
      () =>
        del(`/knowledge/${encodeURIComponent(s.id)}`).then(() =>
          invalidate(['knowledge-snippets', box.id]),
        ),
      'Snippet removed',
    );
  };

  return (
    <div className="space-y-4">
      <Alert tone="neutral">
        <strong>Neuron-safe grounding:</strong> Before drafting or answering for <strong>{box.address}</strong>, OpenInbox scores your active snippets by trigger keywords and injects only the <strong>top 3 matching facts</strong> (alongside any saved CRM contact notes) into the AI prompt.
      </Alert>

      <Card>
        <CardHeader
          icon={<BookOpen className="h-5 w-5" />}
          title="Approved Business Facts & FAQs"
          description={
            box.canSend
              ? `${activeCount} active snippet${activeCount === 1 ? '' : 's'} for ${box.address}`
              : 'You can view snippets for this mailbox but cannot edit them.'
          }
          action={
            box.canSend && (
              <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setEditing({ ...EMPTY_DRAFT })}>
                Add snippet
              </Button>
            )
          }
        />

        {snippets.length === 0 ? (
          <EmptyState title="No knowledge snippets yet">
            Add pricing, retainer tiers, refund policies, or onboarding FAQs so Workers AI drafts accurate replies without guessing.
          </EmptyState>
        ) : (
          <div className="divide-y divide-border">
            {snippets.map((s) => {
              const kwList = s.keywords
                .split(',')
                .map((k) => k.trim())
                .filter(Boolean);
              return (
                <div key={s.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13.5px] font-semibold text-fg">{s.title}</span>
                      <Badge tone={s.isActive ? 'success' : 'neutral'}>{s.isActive ? 'Active' : 'Paused'}</Badge>
                    </div>
                    {kwList.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="text-[11px] text-faint">Keywords:</span>
                        {kwList.map((kw) => (
                          <span
                            key={kw}
                            className="rounded-md bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-muted"
                          >
                            {kw}
                          </span>
                        ))}
                      </div>
                    )}
                    <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-muted">{s.content}</p>
                  </div>
                  {box.canSend && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Switch
                        checked={s.isActive}
                        onChange={(v) => toggleActive(s, v)}
                        disabled={busy === `toggle-${s.id}`}
                        label={`Toggle ${s.title}`}
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={<Pencil />}
                        onClick={() =>
                          setEditing({
                            id: s.id,
                            title: s.title,
                            keywords: s.keywords,
                            content: s.content,
                            isActive: s.isActive,
                          })
                        }
                      >
                        Edit
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={<Trash2 />}
                        loading={busy === `del-${s.id}`}
                        onClick={() => removeSnippet(s)}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <Dialog
        open={!!editing}
        onClose={() => setEditing(null)}
        title={editing?.id ? 'Edit knowledge snippet' : 'New knowledge snippet'}
        description={`Scoped exclusively to ${box.address}.`}
        footer={
          <>
            <Button onClick={() => setEditing(null)}>Cancel</Button>
            <Button
              variant="primary"
              loading={busy === 'save-snippet'}
              disabled={!editing?.title.trim() || !editing?.content.trim()}
              onClick={saveSnippet}
            >
              {editing?.id ? 'Save changes' : 'Add snippet'}
            </Button>
          </>
        }
      >
        {editing && (
          <div className="space-y-4">
            <Field label="Title" hint="Short topic name, e.g. Pricing & Retainers or Refund Policy.">
              <Input
                value={editing.title}
                maxLength={120}
                onChange={(e) => setEditing({ ...editing, title: e.target.value })}
                placeholder="Pricing & Retainers"
              />
            </Field>
            <Field label="Trigger keywords (optional)" hint="Comma-separated words that prioritize this snippet when matching emails.">
              <Input
                value={editing.keywords}
                maxLength={300}
                onChange={(e) => setEditing({ ...editing, keywords: e.target.value })}
                placeholder="price, cost, quote, rate, retainer"
              />
            </Field>
            <Field
              label="Approved facts & answer"
              hint={`${editing.content.length} / ${MAX_CONTENT_CHARS} characters. Keep concise so AI replies stay fast and accurate.`}
            >
              <Textarea
                value={editing.content}
                maxLength={MAX_CONTENT_CHARS}
                rows={6}
                onChange={(e) => setEditing({ ...editing, content: e.target.value.slice(0, MAX_CONTENT_CHARS) })}
                placeholder="Our standard advisory retainer is $3,500/month with a 3-month minimum. Hourly consulting is $250/hr..."
              />
            </Field>
            <div className="flex items-center justify-between rounded-lg border border-border bg-surface-2/50 px-3 py-2.5">
              <div>
                <div className="text-xs font-medium text-fg">Active</div>
                <div className="text-[11px] text-muted">Paused snippets are kept for later and excluded from AI prompts.</div>
              </div>
              <Switch
                checked={editing.isActive}
                onChange={(v) => setEditing({ ...editing, isActive: v })}
                label="Snippet active"
              />
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
