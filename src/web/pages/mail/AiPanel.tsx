import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUp,
  CheckCircle2,
  CircleAlert,
  FileText,
  LoaderCircle,
  Mail,
  Pencil,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { errorText, get, post } from '../../lib/api';
import { displayName, listDate } from '../../lib/format';
import { cn } from '../../lib/utils';
import type { AiChatResponse, AiSavedDraft, AiStatus, AiThreadHit, AiToolCall, Mailbox } from '../../lib/types';
import { Button, IconButton } from '../../components/ui/button';
import { Alert, Badge } from '../../components/ui/misc';
import type { ComposeState } from './Composer';
import { useThread } from './data';

interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  toolCalls?: AiToolCall[];
  draft?: AiSavedDraft | null;
  threads?: AiThreadHit[];
  error?: boolean;
}

// Lightweight safe text renderer for assistant replies (paragraphs, bullets, **bold**, `code`).
function AssistantText({ text }: { text: string }) {
  const blocks = useMemo(() => text.trim().split(/\n{2,}/), [text]);
  const renderInline = (line: string) => {
    const tokens = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
    return tokens.map((tok, i) => {
      if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
        return (
          <strong key={i} className="font-semibold text-fg">
            {tok.slice(2, -2)}
          </strong>
        );
      }
      if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
        return (
          <code key={i} className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[11.5px]">
            {tok.slice(1, -1)}
          </code>
        );
      }
      return tok;
    });
  };

  return (
    <div className="space-y-2 text-[13px] leading-[1.55] break-words">
      {blocks.map((block, idx) => {
        const lines = block.split('\n').filter((l) => l.trim().length > 0);
        const isBullets = lines.length > 0 && lines.every((l) => /^\s*[-*•]\s+/.test(l));
        if (isBullets) {
          return (
            <ul key={idx} className="list-disc space-y-1 pl-4">
              {lines.map((l, j) => (
                <li key={j}>{renderInline(l.replace(/^\s*[-*•]\s+/, ''))}</li>
              ))}
            </ul>
          );
        }
        return (
          <p key={idx} className="whitespace-pre-wrap">
            {lines.map((l, j) => (
              <span key={j}>
                {j > 0 && <br />}
                {renderInline(l)}
              </span>
            ))}
          </p>
        );
      })}
    </div>
  );
}

export function AiPanel({
  mailboxParam,
  mailboxes,
  threadId,
  onClose,
  onOpenDraft,
  onSelectThread,
}: {
  mailboxParam: string;
  mailboxes: Mailbox[];
  threadId: number | null;
  onClose: () => void;
  onOpenDraft: (state: ComposeState) => void;
  onSelectThread: (threadId: number, mailboxId: number) => void;
}) {
  const qc = useQueryClient();
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [lastDraftId, setLastDraftId] = useState<number | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const status = useQuery({
    queryKey: ['ai-status'],
    queryFn: () => get<AiStatus>('/ai/status'),
    staleTime: 5 * 60_000,
  });

  const activeThread = useThread(threadId);
  const scopedMailboxId = mailboxParam !== 'all' && Number.isFinite(Number(mailboxParam)) ? Number(mailboxParam) : null;
  const scopedMailbox = scopedMailboxId ? mailboxes.find((m) => m.id === scopedMailboxId) : null;
  const threadMailbox = activeThread.data ? mailboxes.find((m) => m.id === activeThread.data.thread.mailboxId) : null;
  const canSendThread = activeThread.data ? activeThread.data.canSend : Boolean(scopedMailbox?.canSend ?? mailboxes.some((m) => m.canSend));

  useEffect(() => {
    setLastDraftId(null);
  }, [threadId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns, busy]);

  const invalidateMail = (tid?: number) => {
    qc.invalidateQueries({ queryKey: ['threads'] });
    qc.invalidateQueries({ queryKey: ['mailboxes'] });
    if (tid) qc.invalidateQueries({ queryKey: ['thread', tid] });
  };

  const openSavedDraft = (draft: AiSavedDraft) => {
    onOpenDraft({
      key: `draft-${draft.draftId}`,
      draftId: draft.draftId,
      mailboxId: draft.mailboxId,
      from: draft.from,
      to: draft.to,
      cc: draft.cc,
      bcc: [],
      subject: draft.subject,
      html: draft.html,
      replyToMessageId: null,
      attachments: [],
      title: 'AI Draft',
    });
  };

  const runSummarize = async () => {
    if (!threadId || busy) return;
    setBusy(true);
    const userTurn: ChatTurn = { id: `u-${Date.now()}`, role: 'user', content: 'Summarize this conversation.' };
    setTurns((prev) => [...prev, userTurn]);
    try {
      const res = await post<{ summary: string }>(`/ai/threads/${threadId}/summarize`, {});
      setTurns((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: res.summary,
          toolCalls: [{ name: 'summarize_thread', summary: 'Summarized active thread', ok: true }],
        },
      ]);
    } catch (e) {
      setTurns((prev) => [...prev, { id: `e-${Date.now()}`, role: 'assistant', content: errorText(e), error: true }]);
    } finally {
      setBusy(false);
    }
  };

  const runDraftReply = async (instructions?: string) => {
    if (!threadId || busy) return;
    setBusy(true);
    const label = instructions?.trim() ? `Refine reply draft: ${instructions.trim()}` : 'Draft a reply to this conversation.';
    setTurns((prev) => [...prev, { id: `u-${Date.now()}`, role: 'user', content: label }]);
    try {
      const res = await post<{ draft: AiSavedDraft }>(`/ai/threads/${threadId}/draft`, {
        instructions: instructions?.trim() || undefined,
        draftId: instructions?.trim() ? lastDraftId : null,
      });
      setLastDraftId(res.draft.draftId);
      invalidateMail(res.draft.threadId);
      setTurns((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: `Saved a draft reply to ${res.draft.to.map((a) => displayName(a)).join(', ') || 'recipient'}. Review or edit it in the composer before sending.`,
          toolCalls: [{ name: 'save_reply_draft', summary: 'Saved reply draft to Drafts', ok: true }],
          draft: res.draft,
        },
      ]);
    } catch (e) {
      setTurns((prev) => [...prev, { id: `e-${Date.now()}`, role: 'assistant', content: errorText(e), error: true }]);
    } finally {
      setBusy(false);
    }
  };

  const sendMessage = async (rawText?: string) => {
    const text = (rawText ?? input).trim();
    if (!text || busy) return;
    setInput('');
    if (inputRef.current) inputRef.current.style.height = 'auto';

    const nextUser: ChatTurn = { id: `u-${Date.now()}`, role: 'user', content: text };
    const history = [...turns, nextUser]
      .filter((t) => !t.error)
      .slice(-16)
      .map((t) => ({ role: t.role, content: t.content }));

    setTurns((prev) => [...prev, nextUser]);
    setBusy(true);
    try {
      const res = await post<AiChatResponse>('/ai/chat', {
        mailboxId: scopedMailboxId,
        threadId,
        messages: history,
      });
      if (res.draft) {
        setLastDraftId(res.draft.draftId);
        invalidateMail(res.draft.threadId);
      }
      setTurns((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: res.reply,
          toolCalls: res.toolCalls,
          draft: res.draft,
          threads: res.threads,
        },
      ]);
    } catch (e) {
      setTurns((prev) => [...prev, { id: `e-${Date.now()}`, role: 'assistant', content: errorText(e), error: true }]);
    } finally {
      setBusy(false);
    }
  };

  const suggestions = threadId
    ? [
        'Summarize this conversation',
        'Check my availability and draft a reply with meeting times',
        'Draft a Mutual NDA & signing link for this contact',
      ]
    : [
        'Show my latest unread emails',
        'What meetings do I have upcoming?',
        'Check my signature request statuses',
      ];

  const unavailable = status.data && !status.data.available;
  const scopeLabel = activeThread.data
    ? activeThread.data.thread.subject || '(no subject)'
    : scopedMailbox
      ? scopedMailbox.address
      : mailboxes.length > 1
        ? 'All inboxes'
        : (mailboxes[0]?.address ?? 'Inbox');

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      {/* Header */}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
        <div className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-primary-soft text-primary-text">
          <Sparkles className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-[13px] font-semibold">AI Assistant</span>
            {threadMailbox?.aiAutoDraftEnabled && <Badge tone="primary">Auto-draft</Badge>}
          </div>
          <div className="truncate text-[11.5px] text-faint" title={scopeLabel}>
            {scopeLabel}
          </div>
        </div>
        {turns.length > 0 && (
          <IconButton label="Clear conversation" onClick={() => setTurns([])} icon={<Trash2 />} />
        )}
        <IconButton label="Close AI Assistant" onClick={onClose} icon={<X />} />
      </div>

      {/* Quick actions for active thread */}
      {threadId && !unavailable && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-bg/60 px-3 py-2">
          <Button size="xs" icon={<FileText className="h-3.5 w-3.5" />} disabled={busy} onClick={runSummarize}>
            Summarize
          </Button>
          {canSendThread && (
            <Button size="xs" variant="primary" icon={<Pencil className="h-3.5 w-3.5" />} disabled={busy} onClick={() => runDraftReply()}>
              Draft reply
            </Button>
          )}
        </div>
      )}

      {/* Messages */}
      <div ref={scrollRef} className="scroll-thin min-h-0 flex-1 overflow-y-auto px-3 py-3.5">
        {unavailable && (
          <div className="mb-3">
            <Alert tone="warning">
              Workers AI binding is not connected in this environment. Deploy with the AI binding in <code className="font-mono text-xs">wrangler.jsonc</code> to enable the assistant.
            </Alert>
          </div>
        )}

        {turns.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-4 px-2 py-6 text-center">
            <div className="grid h-11 w-11 place-items-center rounded-2xl border border-border bg-bg text-primary-text shadow-card">
              <Sparkles className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <div className="text-[13.5px] font-semibold">How can I help with your mail?</div>
              <p className="text-xs leading-relaxed text-muted">
                I can summarize threads, search your accessible mailboxes, and save reply drafts for your review. Emails are never sent automatically.
              </p>
            </div>
            <div className="flex w-full flex-col gap-1.5">
              {suggestions.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={busy || unavailable}
                  onClick={() => sendMessage(prompt)}
                  className="rounded-lg border border-border bg-bg/60 px-3 py-2 text-left text-xs text-fg transition-colors hover:border-border-strong hover:bg-surface-2 disabled:opacity-50"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {turns.map((turn) => {
              const isUser = turn.role === 'user';
              return (
                <div key={turn.id} className={cn('flex flex-col gap-1.5', isUser ? 'items-end' : 'items-start')}>
                  {!isUser && turn.toolCalls && turn.toolCalls.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {turn.toolCalls.map((tc, i) => (
                        <span
                          key={`${turn.id}-tc-${i}`}
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-muted"
                        >
                          {tc.ok ? <CheckCircle2 className="h-3 w-3 text-success" /> : <CircleAlert className="h-3 w-3 text-danger" />}
                          {tc.summary}
                        </span>
                      ))}
                    </div>
                  )}

                  <div
                    className={cn(
                      'max-w-[92%] rounded-xl px-3 py-2',
                      isUser
                        ? 'rounded-br-sm bg-primary text-[13px] text-primary-fg'
                        : turn.error
                          ? 'rounded-bl-sm border border-danger/30 bg-danger-soft text-[13px] text-danger'
                          : 'rounded-bl-sm border border-border bg-bg text-fg',
                    )}
                  >
                    {isUser || turn.error ? <div className="whitespace-pre-wrap">{turn.content}</div> : <AssistantText text={turn.content} />}
                  </div>

                  {/* Draft action card */}
                  {!isUser && turn.draft && (
                    <div className="w-full rounded-xl border border-border bg-bg p-2.5 shadow-card">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                        <Pencil className="h-3.5 w-3.5 text-primary-text" />
                        <span className="truncate">{turn.draft.subject}</span>
                      </div>
                      <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-muted">{turn.draft.text}</p>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        <Button size="xs" variant="primary" icon={<Pencil className="h-3 w-3" />} onClick={() => openSavedDraft(turn.draft!)}>
                          Edit & send in composer
                        </Button>
                        <Button size="xs" disabled={busy} onClick={() => runDraftReply('Make this reply shorter and more concise.')}>
                          Shorter
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Clickable thread search hits */}
                  {!isUser && turn.threads && turn.threads.length > 0 && (
                    <div className="w-full space-y-1">
                      {turn.threads.slice(0, 5).map((hit) => (
                        <button
                          key={hit.id}
                          type="button"
                          onClick={() => onSelectThread(hit.id, hit.mailboxId)}
                          className="flex w-full items-start gap-2 rounded-lg border border-border bg-bg px-2.5 py-2 text-left transition-colors hover:border-border-strong hover:bg-surface-2"
                        >
                          <Mail className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-xs font-medium text-fg">{hit.subject || '(no subject)'}</span>
                              <span className="shrink-0 text-[11px] text-faint tabular-nums">{listDate(hit.lastMessageAt)}</span>
                            </div>
                            <div className="truncate text-[11.5px] text-muted">{hit.snippet || hit.participants.map((p) => displayName(p)).join(', ')}</div>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}

            {busy && (
              <div className="flex items-center gap-2 rounded-xl border border-border bg-bg px-3 py-2 text-xs text-muted">
                <LoaderCircle className="h-3.5 w-3.5 animate-spin text-primary-text" />
                Thinking…
              </div>
            )}
          </div>
        )}
      </div>

      {/* Input */}
      <div className="shrink-0 border-t border-border p-2.5">
        <div className="flex items-end gap-1.5 rounded-xl border border-border bg-bg px-2.5 py-1.5 focus-within:border-primary focus-within:ring-2 focus-within:ring-[var(--ring)]">
          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            disabled={busy || unavailable}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendMessage();
              }
            }}
            onInput={(e) => {
              const t = e.currentTarget;
              t.style.height = 'auto';
              t.style.height = `${Math.min(t.scrollHeight, 120)}px`;
            }}
            placeholder={threadId ? 'Ask about this thread or refine a draft…' : 'Search your mail or ask anything…'}
            aria-label="Ask AI Assistant"
            className="max-h-[120px] min-h-[28px] flex-1 resize-none bg-transparent py-1 text-[13px] text-fg placeholder:text-faint"
          />
          <button
            type="button"
            disabled={busy || unavailable || !input.trim()}
            onClick={() => sendMessage()}
            aria-label="Send prompt"
            className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-primary text-primary-fg transition-colors hover:bg-primary-hover disabled:opacity-40"
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
