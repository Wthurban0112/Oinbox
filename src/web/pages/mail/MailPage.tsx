import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useLocation, useNavigate, useParams, useSearchParams, Routes, Route } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { Inbox, Sparkles } from 'lucide-react';
import { api, errorText, post } from '../../lib/api';
import { resolveBrandName } from '../../lib/brand';
import { fullDate } from '../../lib/format';
import { useSession } from '../../lib/session';
import { cn, storageGet, storageSet } from '../../lib/utils';
import { withSignature, Composer, type ComposeState, type SendRequest } from './Composer';
import { MailSidebar } from './MailSidebar';
import { ThreadList } from './ThreadList';
import { ThreadView } from './ThreadView';
import { AiPanel } from './AiPanel';
import { CrmContactPanel } from '../../../crm/web/CrmContactPanel';
import { useMailboxes, useMailSync, useThreadActions, useThreads, useViewAction, useViewCount, type Action, type ActionOpts, type BulkProgress } from './data';
import { useToast } from '../../components/ui/overlay';
import { Button } from '../../components/ui/button';
import { Kbd, PageSpinner } from '../../components/ui/misc';
import type { ThreadSummary } from '../../lib/types';

const BULK_VERBS: Partial<Record<Action, string>> = {
  archive: 'Archiving',
  inbox: 'Moving to Inbox',
  trash: 'Moving to Trash',
  delete: 'Deleting',
  spam: 'Marking as spam',
  read: 'Marking as read',
  unread: 'Marking as unread',
  star: 'Starring',
  unstar: 'Unstarring',
  snooze: 'Snoozing',
};

export default function MailPage() {
  return (
    <Routes>
      <Route path=":mailbox/:view/:threadId?" element={<MailApp />} />
      <Route path="*" element={<Navigate to="/mail/all/inbox" replace />} />
    </Routes>
  );
}

const UNDO_MS = 6000;

function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement;
  return t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName);
}

function MailApp() {
  const params = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const qc = useQueryClient();
  const toast = useToast();
  const mailboxParam = params.mailbox ?? 'all';
  const view = params.view ?? 'inbox';
  const threadId = params.threadId ? Number(params.threadId) : null;
  const query = search.get('q') ?? '';
  const unreadOnly = search.get('unread') === '1';
  const { data: mailboxes, isLoading } = useMailboxes();
  useMailSync(mailboxes);
  const threads = useThreads(mailboxParam, view, query, unreadOnly);
  const list = useMemo(() => threads.data?.pages.flatMap((p) => p.threads) ?? [], [threads.data]);
  const act = useThreadActions();
  const viewAction = useViewAction();
  const [selected, setSelectedIds] = useState<Set<number>>(new Set());
  // Every conversation in the view, not just the loaded ones (Gmail's "Select all conversations").
  const [allMatching, setAllMatching] = useState(false);
  const [progress, setProgress] = useState<BulkProgress | null>(null);
  const setSelected = useCallback((s: Set<number>) => {
    setSelectedIds(s);
    setAllMatching(false);
  }, []);
  const pageAllSelected = list.length > 0 && list.every((t) => selected.has(t.id));
  const wholeViewPossible = !!threads.hasNextPage && view !== 'search' && view !== 'scheduled';
  const { data: matchCount } = useViewCount(mailboxParam, view, wholeViewPossible && (pageAllSelected || allMatching), unreadOnly);
  const [focusIndex, setFocusIndex] = useState(0);
  const [drawer, setDrawer] = useState(false);
  const [aiOpen, setAiOpenState] = useState<boolean>(() => storageGet('oi.aiPanelOpen', false));
  const [crmOpen, setCrmOpenState] = useState<boolean>(() => storageGet('oi.crmPanelOpen', true));
  const setAiOpen = useCallback((next: boolean | ((v: boolean) => boolean)) => {
    setAiOpenState((prev) => {
      const value = typeof next === 'function' ? next(prev) : next;
      storageSet('oi.aiPanelOpen', value);
      if (value && typeof window !== 'undefined' && window.innerWidth < 1536) {
        setCrmOpenState(false);
      }
      return value;
    });
  }, []);
  const setCrmOpen = useCallback((next: boolean | ((v: boolean) => boolean)) => {
    setCrmOpenState((prev) => {
      const value = typeof next === 'function' ? next(prev) : next;
      storageSet('oi.crmPanelOpen', value);
      if (value && typeof window !== 'undefined' && window.innerWidth < 1536) {
        setAiOpenState(false);
      }
      return value;
    });
  }, []);
  const [crmFocusContact, setCrmFocusContact] = useState<{ email: string; name?: string; nonce: number } | null>(null);
  const openCrmContact = useCallback(
    (email: string, name?: string) => {
      setCrmFocusContact({ email, name, nonce: Date.now() });
      setCrmOpen(true);
    },
    [setCrmOpen],
  );
  const [composers, setComposers] = useState<ComposeState[]>([]);
  const [replyRequest, setReplyRequest] = useState<{ kind: 'reply' | 'replyAll' | 'forward'; nonce: number } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const pending = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const gPressed = useRef(false);

  useEffect(() => {
    setSelected(new Set());
    setFocusIndex(0);
  }, [mailboxParam, view, query, unreadOnly, setSelected]);

  // Runs an action on the selection. With `whole`, on every conversation in the view, one server
  // batch at a time with progress shown above the list.
  const bulkAction = useCallback(
    (action: Action, opts: ActionOpts = {}, label?: string, whole = allMatching) => {
      if (whole) {
        if (progress) {
          toast.info('Wait for the current action to finish.');
          return;
        }
        setSelected(new Set());
        setProgress({ verb: BULK_VERBS[action] ?? 'Updating', done: 0, total: matchCount && !matchCount.capped ? matchCount.count : null });
        viewAction(mailboxParam, view, action, opts, (done) => setProgress((p) => p && { ...p, done }))
          .then((n) => toast.success(`${label ?? 'Updated'} · ${n.toLocaleString()} conversation${n === 1 ? '' : 's'}`))
          .catch((e: Error & { done?: number }) => toast.error(`Stopped after ${(e.done ?? 0).toLocaleString()} conversations: ${errorText(e)}`))
          .finally(() => setProgress(null));
        return;
      }
      if (!selected.size) return;
      act([...selected], action, opts)
        .then(() => label && toast.success(label))
        .catch(() => toast.error('Something went wrong.'));
      setSelected(new Set());
    },
    [allMatching, progress, matchCount, mailboxParam, view, selected, act, viewAction, setSelected, toast],
  );

  const base = `/mail/${mailboxParam}/${view}`;
  const suffix = view === 'search' ? `?q=${encodeURIComponent(query)}` : unreadOnly ? '?unread=1' : '';
  const openThread = useCallback(
    (t: ThreadSummary) => {
      // A new message that was never sent opens in the composer.
      if (t.messageCount === 0 && t.draftCount > 0) {
        api<{ messages: { id: number; status: string; from: { address: string }; to: never[]; cc: never[]; bcc: never[]; subject: string; html: string | null; text: string; attachments: { id: number; filename: string; size: number }[] }[] }>(`/threads/${t.id}`).then((d) => {
          const draft = d.messages.find((m) => m.status === 'draft');
          if (draft)
            openCompose({
              key: `draft-${draft.id}`,
              draftId: draft.id,
              mailboxId: t.mailboxId,
              from: draft.from.address,
              to: draft.to,
              cc: draft.cc,
              bcc: draft.bcc,
              subject: draft.subject,
              html: draft.html ?? `<p>${draft.text}</p>`,
              attachments: draft.attachments.map((a) => ({ key: `a-${a.id}`, attachmentId: a.id, filename: a.filename, size: a.size })),
            });
        });
        return;
      }
      navigate(`${base}/${t.id}${suffix}`);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [base, suffix, navigate],
  );

  const openCompose = useCallback(
    (state?: Partial<ComposeState>) => {
      const boxes = (mailboxes ?? []).filter((m) => m.canSend);
      const preferred = boxes.find((m) => String(m.id) === mailboxParam) ?? boxes[0];
      if (!preferred && !state?.mailboxId) {
        toast.error('You cannot send from any inbox. Ask an admin for access.');
        return;
      }
      const box = (mailboxes ?? []).find((m) => m.id === state?.mailboxId) ?? preferred!;
      const full: ComposeState = {
        key: `c-${Date.now()}`,
        mailboxId: box.id,
        from: box.address,
        to: [],
        cc: [],
        bcc: [],
        subject: '',
        html: withSignature('<p></p>', box.signature),
        attachments: [],
        ...state,
      };
      setComposers((cs) => (cs.some((c) => c.key === full.key) ? cs : [...cs.slice(-1), full]));
    },
    [mailboxes, mailboxParam, toast],
  );

  // mailto: style links, e.g. /mail/all/inbox?compose=ann@example.com (empty: a blank message).
  useEffect(() => {
    if (search.has('compose') && mailboxes) {
      const to = search.get('compose');
      openCompose(to ? { to: [{ name: '', address: to }] } : undefined);
      navigate(location.pathname, { replace: true });
    }
  }, [search, mailboxes, openCompose, navigate, location.pathname]);

  // The command palette lives in the app shell and asks for these.
  useEffect(() => {
    const compose = () => openCompose();
    const focusSearch = () => searchRef.current?.focus();
    window.addEventListener('oi:compose', compose);
    window.addEventListener('oi:search', focusSearch);
    return () => {
      window.removeEventListener('oi:compose', compose);
      window.removeEventListener('oi:search', focusSearch);
    };
  }, [openCompose]);

  const refresh = useCallback(() => {
    qc.invalidateQueries({ queryKey: ['threads'] });
    qc.invalidateQueries({ queryKey: ['thread'] });
    qc.invalidateQueries({ queryKey: ['mailboxes'] });
  }, [qc]);

  const doSend = useCallback(
    async (id: number, sendAt?: number | null) => {
      // A failed send stays in the thread as a failed message; Retry sends it again.
      const retry = {
        label: 'Retry',
        onClick: () =>
          post<{ status: string; error?: string }>(`/messages/${id}/retry`)
            .then((r) => (r.status === 'sent' ? toast.success('Message sent') : toast.error(r.error ? `Not sent: ${r.error}` : 'Still not sent.')))
            .catch((e) => toast.error(errorText(e)))
            .finally(refresh),
      };
      try {
        const r = await post<{ status: string; error?: string }>(`/drafts/${id}/send`, { sendAt: sendAt ?? null });
        if (r.status === 'sent') toast.success('Message sent');
        else if (r.status === 'scheduled')
          toast.success(`Scheduled for ${fullDate(sendAt!)}`, {
            label: 'Undo',
            onClick: () => post(`/messages/${id}/cancel-schedule`).then(() => toast.success('Moved back to drafts')).catch((e) => toast.error(errorText(e))).finally(refresh),
          });
        else toast.error(r.error ? `Not sent: ${r.error}` : 'Not sent.', retry);
      } catch (e) {
        toast.error(`Not sent: ${errorText(e)}`);
      } finally {
        refresh();
      }
    },
    [refresh, toast],
  );

  // Undo send: the message waits a few seconds in the browser before it goes out.
  const onSend = useCallback(
    (r: SendRequest) => {
      if (r.sendAt) {
        doSend(r.draftId, r.sendAt);
        return;
      }
      const timer = setTimeout(() => {
        pending.current.delete(r.draftId);
        doSend(r.draftId);
      }, UNDO_MS);
      pending.current.set(r.draftId, timer);
      toast.pending(
        'Sending…',
        {
          label: 'Undo',
          onClick: () => {
            clearTimeout(timer);
            pending.current.delete(r.draftId);
            openCompose({ ...r.state, key: `undo-${r.draftId}-${Date.now()}`, draftId: r.draftId });
          },
        },
        UNDO_MS,
      );
    },
    [doSend, openCompose, toast],
  );

  // Leaving the page sends anything still waiting for its undo window.
  useEffect(() => {
    const flush = () => {
      const csrf = document.cookie.match(/(?:^|;\s*)oi_csrf=([^;]+)/)?.[1] ?? '';
      for (const [id, timer] of pending.current) {
        clearTimeout(timer);
        fetch(`/api/drafts/${id}/send`, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: '{}' });
      }
      pending.current.clear();
    };
    window.addEventListener('pagehide', flush);
    return () => window.removeEventListener('pagehide', flush);
  }, []);

  const lastViewRef = useRef<string>('inbox');
  useEffect(() => {
    if (view && view !== 'search') lastViewRef.current = view;
  }, [view]);

  const onSearch = useCallback(
    (q: string) => {
      const clean = q.trim();
      if (clean) {
        navigate(`/mail/${mailboxParam}/search?q=${encodeURIComponent(clean)}`, { replace: view === 'search' });
      } else {
        navigate(`/mail/${mailboxParam}/${lastViewRef.current || 'inbox'}`);
      }
    },
    [mailboxParam, navigate, view],
  );

  // Keyboard shortcuts (Ctrl/⌘ K is in the app shell).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('[role="dialog"]')) return;
      const focused = list[focusIndex];
      const target = threadId ? [threadId] : selected.size ? [...selected] : focused ? [focused.id] : [];
      // Actions on the selection go through bulkAction, which also covers "every conversation".
      const onSelection = !threadId && (allMatching || selected.size > 0);
      if (gPressed.current) {
        gPressed.current = false;
        const map: Record<string, string> = { i: 'inbox', s: 'sent', d: 'drafts', a: 'archive', t: 'trash', p: 'spam', z: 'snoozed' };
        if (map[e.key]) navigate(`/mail/${mailboxParam}/${map[e.key]}`);
        return;
      }
      const leave = () => threadId && navigate(`${base}${suffix}`);
      switch (e.key) {
        case 'c':
          e.preventDefault();
          openCompose();
          break;
        case '/':
          e.preventDefault();
          searchRef.current?.focus();
          break;
        case '?':
          window.dispatchEvent(new CustomEvent('oi:shortcuts'));
          break;
        case 'g':
          gPressed.current = true;
          setTimeout(() => (gPressed.current = false), 1200);
          break;
        case 'j':
        case 'ArrowDown':
          if (threadId) {
            const i = list.findIndex((t) => t.id === threadId);
            if (list[i + 1]) openThread(list[i + 1]);
          } else setFocusIndex((i) => Math.min(i + 1, list.length - 1));
          break;
        case 'k':
        case 'ArrowUp':
          if (threadId) {
            const i = list.findIndex((t) => t.id === threadId);
            if (i > 0) openThread(list[i - 1]);
          } else setFocusIndex((i) => Math.max(i - 1, 0));
          break;
        case 'o':
        case 'Enter':
          if (!threadId && focused) openThread(focused);
          break;
        case 'u':
        case 'Escape':
          if (threadId) navigate(`${base}${suffix}`);
          else setSelected(new Set());
          break;
        case 'x':
          if (focused) {
            const n = new Set(selected);
            if (n.has(focused.id)) n.delete(focused.id);
            else n.add(focused.id);
            setSelected(n);
          }
          break;
        case 'e':
          if (onSelection) bulkAction(view === 'archive' ? 'inbox' : 'archive', {}, view === 'archive' ? 'Moved to Inbox' : 'Archived');
          else if (target.length) act(target, view === 'archive' ? 'inbox' : 'archive').then(() => toast.success(view === 'archive' ? 'Moved to Inbox' : 'Archived'));
          leave();
          break;
        case '#':
          if (onSelection) bulkAction('trash', {}, 'Moved to Trash');
          else if (target.length) act(target, 'trash').then(() => toast.success('Moved to Trash'));
          leave();
          break;
        case '!':
          if (onSelection) bulkAction('spam', {}, 'Marked as spam');
          else if (target.length) act(target, 'spam').then(() => toast.success('Marked as spam'));
          leave();
          break;
        case 's': {
          const t = list.find((x) => x.id === target[0]);
          if (onSelection) bulkAction(t?.starred ? 'unstar' : 'star');
          else if (target.length) act(target, t?.starred ? 'unstar' : 'star');
          break;
        }
        case 'I':
          if (onSelection) bulkAction('read');
          else if (target.length) act(target, 'read');
          break;
        case 'U':
          if (onSelection) bulkAction('unread');
          else if (target.length) act(target, 'unread');
          break;
        case 'r':
        case 'a':
        case 'f':
          if (threadId) {
            e.preventDefault();
            setReplyRequest({ kind: e.key === 'r' ? 'reply' : e.key === 'a' ? 'replyAll' : 'forward', nonce: Date.now() });
          }
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [list, focusIndex, selected, allMatching, threadId, view, base, suffix, mailboxParam, navigate, openCompose, openThread, act, bulkAction, setSelected, toast]);

  const { data: session } = useSession();
  const brandName = resolveBrandName(session?.instanceName);

  // The browser tab shows the unread count and configured brand name.
  useEffect(() => {
    const unread = (mailboxes ?? []).reduce((n, m) => n + (m.unread.inbox ?? 0), 0);
    document.title = unread ? `(${unread}) Inbox · ${brandName}` : brandName;
    return () => {
      document.title = brandName;
    };
  }, [mailboxes, brandName]);

  if (isLoading || !mailboxes) return <PageSpinner />;

  const position = threadId ? list.findIndex((t) => t.id === threadId) : -1;
  const nav =
    position >= 0
      ? {
          index: position,
          total: list.length,
          prev: position > 0 ? () => openThread(list[position - 1]) : undefined,
          next: list[position + 1] ? () => openThread(list[position + 1]) : undefined,
        }
      : undefined;

  return (
    <div className="flex h-full min-h-0">
      {/* Sidebar: drawer on mobile */}
      <div className={cn('fixed inset-0 z-30 bg-scrim md:hidden', drawer ? 'block animate-fade-in' : 'hidden')} onClick={() => setDrawer(false)} />
      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-40 w-[304px] bg-bg shadow-pop transition-transform md:static md:z-auto md:w-64 md:translate-x-0 md:border-r md:border-border md:shadow-none',
          drawer ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        <MailSidebar mailboxes={mailboxes} current={mailboxParam} view={view} unreadOnly={unreadOnly} onCompose={() => { setDrawer(false); openCompose(); }} onNavigate={() => setDrawer(false)} onClose={() => setDrawer(false)} />
      </aside>
      <section className={cn('relative min-h-0 w-full flex-col border-border md:flex md:w-[380px] md:shrink-0 md:border-r lg:w-[400px]', threadId ? 'hidden' : 'flex')}>
        <ThreadList
          mailbox={mailboxParam}
          view={view}
          query={query}
          unreadOnly={unreadOnly}
          onToggleUnread={() => navigate(`/mail/${mailboxParam}/${view}${unreadOnly ? '' : '?unread=1'}`)}
          mailboxes={mailboxes}
          activeId={threadId}
          focusIndex={focusIndex}
          setFocusIndex={setFocusIndex}
          selected={selected}
          setSelected={setSelected}
          allMatching={allMatching}
          setAllMatching={setAllMatching}
          matchCount={matchCount ?? null}
          progress={progress}
          onBulk={bulkAction}
          onOpen={openThread}
          onSearch={onSearch}
          onMenu={() => setDrawer(true)}
          onCompose={() => openCompose()}
          searchRef={searchRef}
          aiOpen={aiOpen}
          onToggleAi={() => setAiOpen((v) => !v)}
        />
      </section>
      <section className={cn('min-h-0 min-w-0 flex-1', threadId ? 'block' : 'hidden md:block')}>
        {threadId ? (
          <ThreadView
            key={threadId}
            threadId={threadId}
            mailboxes={mailboxes}
            onBack={() => navigate(`${base}${suffix}`)}
            onSend={onSend}
            onOpenDraft={(s) => openCompose(s)}
            replyRequest={replyRequest}
            nav={nav}
            aiOpen={aiOpen}
            onToggleAi={() => setAiOpen((v) => !v)}
            crmOpen={crmOpen}
            onToggleCrm={() => setCrmOpen((v) => !v)}
            onOpenCrmContact={openCrmContact}
            showBrandBadge={mailboxParam === 'all' && mailboxes.length > 1}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center pb-10 text-center">
            <div className="mb-[18px] grid h-[52px] w-[52px] place-items-center rounded-[15px] border border-border bg-surface text-faint shadow-card">
              <Inbox className="h-[22px] w-[22px]" />
            </div>
            <div className="text-[15px] font-semibold">Select a conversation</div>
            <div className="mt-2 flex flex-wrap items-center justify-center gap-1.5 text-[13px] text-muted">
              Press <Kbd>c</Kbd> to compose, <Kbd>/</Kbd> to search, <Kbd>?</Kbd> for shortcuts
            </div>
            {!aiOpen && (
              <Button size="sm" icon={<Sparkles className="h-3.5 w-3.5" />} className="mt-4" onClick={() => setAiOpen(true)}>
                Open AI Assistant
              </Button>
            )}
          </div>
        )}
      </section>

      {/* Collapsible Auto-Enriched CRM Contact Sidebar (docked on xl+ when a thread is open, slide-over on smaller viewports) */}
      {threadId && crmOpen && (
        <>
          <div className="fixed inset-0 z-30 bg-scrim xl:hidden animate-fade-in" onClick={() => setCrmOpen(false)} />
          <aside className="fixed inset-y-0 right-0 z-40 w-[min(340px,100vw)] border-l border-border bg-surface shadow-pop xl:static xl:z-auto xl:w-[320px] xl:shrink-0 xl:shadow-none">
            <CrmContactPanel
              threadId={threadId}
              mailboxes={mailboxes}
              focusContact={crmFocusContact}
              onClose={() => setCrmOpen(false)}
              onSelectThread={(tid, mid) => {
                const targetBox = mailboxParam === 'all' ? 'all' : String(mid);
                navigate(`/mail/${targetBox}/allmail/${tid}`);
              }}
            />
          </aside>
        </>
      )}

      {/* Collapsible AI Assistant side panel (docked on xl+, slide-over drawer on smaller viewports) */}
      {aiOpen && (
        <>
          <div className="fixed inset-0 z-30 bg-scrim xl:hidden animate-fade-in" onClick={() => setAiOpen(false)} />
          <aside className="fixed inset-y-0 right-0 z-40 w-[min(360px,100vw)] border-l border-border bg-surface shadow-pop xl:static xl:z-auto xl:w-[360px] xl:shrink-0 xl:shadow-none">
            <AiPanel
              mailboxParam={mailboxParam}
              mailboxes={mailboxes}
              threadId={threadId}
              onClose={() => setAiOpen(false)}
              onOpenDraft={(s) => openCompose(s)}
              onSelectThread={(tid, mid) => {
                const targetBox = mailboxParam === 'all' ? 'all' : String(mid);
                navigate(`/mail/${targetBox}/allmail/${tid}`);
              }}
            />
          </aside>
        </>
      )}

      <div className="pointer-events-none fixed right-0 bottom-0 z-30 flex items-end gap-3 px-2 sm:right-6">
        {composers.map((c) => (
          <Composer key={c.key} initial={c} mailboxes={mailboxes} variant="floating" onClose={() => setComposers((cs) => cs.filter((x) => x.key !== c.key))} onSend={onSend} />
        ))}
      </div>
    </div>
  );
}
