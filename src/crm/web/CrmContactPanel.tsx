// Auto-Enriched CRM Contact Sidebar for any open email thread.
// Displays editable contact details, debounced auto-saving Private Notes, and 360-degree cross-module history
// (past email threads, bookings, and e-signature documents/NDAs).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Building2,
  CalendarCheck,
  Check,
  ContactRound,
  ExternalLink,
  FileSignature,
  LoaderCircle,
  Mail,
  Phone,
  Plus,
  StickyNote,
  Tag,
  UserRound,
  X,
} from 'lucide-react';
import { errorText, get, put } from '../../web/lib/api';
import { listDate } from '../../web/lib/format';
import { ownAddresses } from '../../web/lib/mail';
import { cn } from '../../web/lib/utils';
import type { Address, Mailbox, ThreadDetail } from '../../web/lib/types';
import { Avatar, Badge, PageSpinner } from '../../web/components/ui/misc';
import { useToast } from '../../web/components/ui/overlay';
import type { CrmContact, CrmContactProfile } from '../types';
import { BrandBadge, resolveBrandIdentity } from './BrandBadge';
import { SentInvitesCard } from './SentInvitesCard';

interface ContactFormState {
  fullName: string;
  company: string;
  phone: string;
  tags: string[];
  privateNotes: string;
}

function extractExternalContacts(detail: ThreadDetail | undefined, own: Set<string>): Address[] {
  if (!detail) return [];
  const seen = new Map<string, Address>();
  const add = (addr: Address | null | undefined) => {
    if (!addr?.address) return;
    const key = addr.address.trim().toLowerCase();
    if (!key || own.has(key)) return;
    const prev = seen.get(key);
    if (!prev || (!prev.name && addr.name)) {
      seen.set(key, { name: addr.name?.trim() || '', address: key });
    }
  };

  // Prioritize latest inbound sender first so the primary external contact is selected immediately.
  const nonDrafts = detail.messages.filter((m) => m.status !== 'draft');
  for (const m of [...nonDrafts].reverse()) {
    if (m.direction === 'in') {
      add(m.replyTo);
      add(m.from);
    }
  }
  for (const m of [...nonDrafts].reverse()) {
    add(m.from);
    for (const r of m.to) add(r);
    for (const r of m.cc) add(r);
  }
  for (const p of detail.thread.participants) add(p);
  return [...seen.values()];
}

function docStatusTone(status: string): 'success' | 'warning' | 'danger' | 'primary' | 'neutral' {
  switch (status) {
    case 'completed':
      return 'success';
    case 'viewed':
      return 'primary';
    case 'pending':
      return 'warning';
    case 'declined':
      return 'danger';
    default:
      return 'neutral';
  }
}

export function CrmContactPanel({
  threadId,
  mailboxes,
  focusContact,
  onClose,
  onSelectThread,
}: {
  threadId: number;
  mailboxes: Mailbox[];
  focusContact?: { email: string; name?: string; nonce: number } | null;
  onClose: () => void;
  onSelectThread: (threadId: number, mailboxId: number) => void;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();

  const own = useMemo(() => ownAddresses(mailboxes), [mailboxes]);
  const mailboxById = useMemo(() => new Map(mailboxes.map((m) => [m.id, m])), [mailboxes]);

  const threadQ = useQuery({
    queryKey: ['thread', threadId],
    queryFn: () => get<ThreadDetail>(`/threads/${threadId}`),
    enabled: threadId > 0,
  });

  const contacts = useMemo(() => {
    const base = extractExternalContacts(threadQ.data, own);
    const focusAddr = focusContact?.email?.trim().toLowerCase();
    if (focusAddr && !base.some((c) => c.address === focusAddr)) {
      return [{ address: focusAddr, name: focusContact?.name?.trim() || '' }, ...base];
    }
    return base;
  }, [threadQ.data, own, focusContact]);
  const [selectedEmail, setSelectedEmail] = useState<string>('');

  useEffect(() => {
    const focusAddr = focusContact?.email?.trim().toLowerCase();
    if (focusAddr) setSelectedEmail(focusAddr);
  }, [focusContact?.email, focusContact?.nonce]);

  useEffect(() => {
    if (!contacts.length) {
      setSelectedEmail('');
      return;
    }
    if (!selectedEmail || !contacts.some((c) => c.address === selectedEmail)) {
      setSelectedEmail(contacts[0].address);
    }
  }, [contacts, selectedEmail]);

  const activeContact = contacts.find((c) => c.address === selectedEmail) ?? contacts[0] ?? null;

  const profileQ = useQuery({
    queryKey: ['crm', 'contact', activeContact?.address ?? ''],
    queryFn: () => {
      const qs = new URLSearchParams({ email: activeContact!.address });
      if (activeContact!.name) qs.set('name', activeContact!.name);
      return get<CrmContactProfile>(`/crm/contact?${qs.toString()}`);
    },
    enabled: !!activeContact?.address,
  });

  const [form, setForm] = useState<ContactFormState>({
    fullName: '',
    company: '',
    phone: '',
    tags: [],
    privateNotes: '',
  });
  const [tagDraft, setTagDraft] = useState('');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const latestFormRef = useRef(form);
  const loadedEmailRef = useRef<string>('');

  useEffect(() => {
    latestFormRef.current = form;
  }, [form]);

  // Hydrate local editable form whenever a contact profile loads for a new email.
  useEffect(() => {
    const c = profileQ.data?.contact;
    if (!c) return;
    if (loadedEmailRef.current === c.email && dirtyRef.current) return;
    loadedEmailRef.current = c.email;
    dirtyRef.current = false;
    setForm({
      fullName: c.fullName,
      company: c.company,
      phone: c.phone,
      tags: c.tags,
      privateNotes: c.privateNotes,
    });
    setSaveState('idle');
  }, [profileQ.data?.contact]);

  const persist = useCallback(
    async (emailToSave: string, snapshot: ContactFormState) => {
      if (!emailToSave) return;
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      setSaveState('saving');
      try {
        const res = await put<{ contact: CrmContact }>('/crm/contact', {
          email: emailToSave,
          fullName: snapshot.fullName,
          company: snapshot.company,
          phone: snapshot.phone,
          tags: snapshot.tags,
          privateNotes: snapshot.privateNotes,
        });
        dirtyRef.current = false;
        setSaveState('saved');
        qc.setQueryData<CrmContactProfile>(['crm', 'contact', emailToSave], (prev) =>
          prev ? { ...prev, contact: res.contact } : prev,
        );
      } catch (e) {
        setSaveState('error');
        toast.error(`Could not save contact: ${errorText(e)}`);
      }
    },
    [qc, toast],
  );

  // Clear pending debounce timer when switching contacts or unmounting.
  useEffect(() => {
    return () => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [activeContact?.address]);

  const scheduleSave = useCallback(
    (next: ContactFormState, delayMs = 700) => {
      const email = activeContact?.address;
      if (!email) return;
      dirtyRef.current = true;
      setSaveState('idle');
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        void persist(email, next);
      }, delayMs);
    },
    [activeContact?.address, persist],
  );

  const updateField = <K extends keyof ContactFormState>(key: K, value: ContactFormState[K], immediate = false) => {
    const next = { ...latestFormRef.current, [key]: value };
    setForm(next);
    if (immediate && activeContact?.address) {
      dirtyRef.current = true;
      void persist(activeContact.address, next);
    } else {
      scheduleSave(next);
    }
  };

  const addTag = (raw: string) => {
    const pieces = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!pieces.length) return;
    const merged = [...new Set([...form.tags, ...pieces])].slice(0, 20);
    setTagDraft('');
    updateField('tags', merged, true);
  };

  const removeTag = (tag: string) => {
    updateField(
      'tags',
      form.tags.filter((t) => t !== tag),
      true,
    );
  };

  const history = profileQ.data?.history;
  const nowMs = Date.now();

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      {/* Header */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-3.5">
        <div className="flex items-center gap-2">
          <span className="grid h-6 w-6 place-items-center rounded-md bg-primary-soft text-primary-text">
            <ContactRound className="h-3.5 w-3.5" />
          </span>
          <span className="text-[13.5px] font-semibold text-fg">Contact & CRM</span>
        </div>
        <div className="flex items-center gap-1.5">
          {saveState === 'saving' && (
            <span className="inline-flex items-center gap-1 text-[11px] text-faint">
              <LoaderCircle className="h-3 w-3 animate-spin" /> Saving
            </span>
          )}
          {saveState === 'saved' && (
            <span className="inline-flex items-center gap-1 text-[11px] text-success">
              <Check className="h-3 w-3" /> Saved
            </span>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Contact & CRM"
            className="grid h-7 w-7 place-items-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-fg"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Multi-participant picker when a thread has several external contacts */}
      {contacts.length > 1 && (
        <div className="flex items-center gap-1 overflow-x-auto border-b border-border px-3 py-2">
          {contacts.map((c) => {
            const active = c.address === activeContact?.address;
            return (
              <button
                key={c.address}
                type="button"
                onClick={() => setSelectedEmail(c.address)}
                className={cn(
                  'shrink-0 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors',
                  active ? 'bg-primary-soft text-primary-text' : 'text-muted hover:bg-surface-2 hover:text-fg',
                )}
              >
                {c.name || c.address.split('@')[0]}
              </button>
            );
          })}
        </div>
      )}

      {/* Body */}
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-3.5">
        {threadQ.isLoading || (activeContact && profileQ.isLoading) ? (
          <div className="flex h-48 items-center justify-center">
            <PageSpinner />
          </div>
        ) : !activeContact ? (
          <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
            <div className="mb-3 grid h-10 w-10 place-items-center rounded-xl bg-surface-2 text-muted">
              <UserRound className="h-5 w-5" />
            </div>
            <div className="text-sm font-medium text-fg">No external contact</div>
            <p className="mt-1 text-xs text-muted">
              This conversation only includes your own business addresses.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Identity Header */}
            <div className="flex items-center gap-3 rounded-xl border border-border bg-bg/60 p-3">
              <Avatar name={form.fullName || activeContact.name || activeContact.address} address={activeContact.address} size={38} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13.5px] font-semibold text-fg">
                  {form.fullName || activeContact.name || activeContact.address.split('@')[0]}
                </div>
                <div className="truncate text-xs text-muted">{activeContact.address}</div>
                {form.company && <div className="mt-0.5 truncate text-[11.5px] text-faint">{form.company}</div>}
              </div>
            </div>

            {/* Editable CRM Details */}
            <div className="space-y-2.5 rounded-xl border border-border bg-surface p-3">
              <div className="text-[11px] font-semibold tracking-wider text-faint uppercase">Contact Details</div>
              <label className="flex items-center gap-2 rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs focus-within:border-primary">
                <UserRound className="h-3.5 w-3.5 shrink-0 text-faint" />
                <input
                  value={form.fullName}
                  onChange={(e) => updateField('fullName', e.target.value)}
                  onBlur={() => dirtyRef.current && void persist(activeContact.address, latestFormRef.current)}
                  placeholder="Full name"
                  aria-label="Full name"
                  className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-faint"
                />
              </label>
              <label className="flex items-center gap-2 rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs focus-within:border-primary">
                <Building2 className="h-3.5 w-3.5 shrink-0 text-faint" />
                <input
                  value={form.company}
                  onChange={(e) => updateField('company', e.target.value)}
                  onBlur={() => dirtyRef.current && void persist(activeContact.address, latestFormRef.current)}
                  placeholder="Company"
                  aria-label="Company"
                  className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-faint"
                />
              </label>
              <label className="flex items-center gap-2 rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs focus-within:border-primary">
                <Phone className="h-3.5 w-3.5 shrink-0 text-faint" />
                <input
                  value={form.phone}
                  onChange={(e) => updateField('phone', e.target.value)}
                  onBlur={() => dirtyRef.current && void persist(activeContact.address, latestFormRef.current)}
                  placeholder="Phone number"
                  aria-label="Phone number"
                  className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-faint"
                />
              </label>

              {/* Tags */}
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted">
                  <Tag className="h-3 w-3 text-faint" />
                  Tags
                </div>
                {form.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {form.tags.map((tag) => (
                      <span
                        key={tag}
                        className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary-soft/60 px-2 py-0.5 text-[11px] font-medium text-primary-text"
                      >
                        {tag}
                        <button
                          type="button"
                          onClick={() => removeTag(tag)}
                          aria-label={`Remove tag ${tag}`}
                          className="rounded-full hover:bg-primary/20"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    addTag(tagDraft);
                  }}
                  className="flex items-center gap-1.5"
                >
                  <input
                    value={tagDraft}
                    onChange={(e) => setTagDraft(e.target.value)}
                    placeholder="Add tag (e.g. VIP, Lead)…"
                    aria-label="Add CRM tag"
                    className="min-w-0 flex-1 rounded-lg border border-border bg-bg px-2.5 py-1 text-xs text-fg outline-none placeholder:text-faint focus:border-primary"
                  />
                  <button
                    type="submit"
                    disabled={!tagDraft.trim()}
                    aria-label="Add tag"
                    className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-border bg-surface-2 text-muted transition-colors hover:text-fg disabled:opacity-40"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </form>
              </div>
            </div>

            {/* Debounced Auto-Saving Private Notes */}
            <div className="space-y-1.5 rounded-xl border border-border bg-surface p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-faint uppercase">
                  <StickyNote className="h-3 w-3" />
                  Private Notes
                </div>
                <span className="text-[10.5px] text-faint">Used by AI · Auto-saves</span>
              </div>
              <textarea
                value={form.privateNotes}
                onChange={(e) => updateField('privateNotes', e.target.value)}
                onBlur={() => dirtyRef.current && void persist(activeContact.address, latestFormRef.current)}
                rows={4}
                placeholder="Deal context, preferences, billing notes, renewal dates… Only visible to you."
                aria-label="Private CRM notes"
                className="w-full resize-y rounded-lg border border-border bg-bg px-2.5 py-2 text-xs leading-relaxed text-fg outline-none placeholder:text-faint focus:border-primary"
              />
            </div>

            {/* 360° Interaction History */}
            <div className="space-y-3">
              <div className="text-[11px] font-semibold tracking-wider text-faint uppercase">360° History</div>

              {/* 1. Email Threads */}
              <div className="rounded-xl border border-border bg-surface p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                    <Mail className="h-3.5 w-3.5 text-muted" />
                    Email Threads
                  </span>
                  <Badge>{history?.threadCount ?? 0}</Badge>
                </div>
                {history?.threads.length ? (
                  <div className="space-y-1.5">
                    {history.threads.map((th) => {
                      const box = mailboxById.get(th.mailboxId);
                      const brand = box ? resolveBrandIdentity(box) : null;
                      const isCurrent = th.id === threadId;
                      return (
                        <button
                          key={th.id}
                          type="button"
                          onClick={() => onSelectThread(th.id, th.mailboxId)}
                          className={cn(
                            'flex w-full flex-col gap-0.5 rounded-lg border px-2.5 py-1.5 text-left transition-colors',
                            isCurrent
                              ? 'border-primary/40 bg-primary-soft/30'
                              : 'border-transparent bg-bg/70 hover:border-border hover:bg-surface-2',
                          )}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className={cn('truncate text-xs', th.unreadCount > 0 ? 'font-semibold text-fg' : 'font-medium text-fg')}>
                              {th.subject || '(no subject)'}
                            </span>
                            <span className="shrink-0 text-[10.5px] text-faint tabular-nums">{listDate(th.lastMessageAt)}</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            {brand && <BrandBadge label={brand.label} color={brand.color} size="xs" />}
                            <span className="min-w-0 flex-1 truncate text-[11px] text-muted">{th.snippet || th.folder}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-faint">No past conversations found.</p>
                )}
              </div>

              {/* 2. Bookings */}
              <div className="rounded-xl border border-border bg-surface p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                    <CalendarCheck className="h-3.5 w-3.5 text-muted" />
                    Bookings
                  </span>
                  <button
                    type="button"
                    onClick={() => navigate('/calendar')}
                    className="inline-flex items-center gap-0.5 text-[11px] text-primary-text hover:underline"
                  >
                    Calendar <ExternalLink className="h-2.5 w-2.5" />
                  </button>
                </div>
                {history?.bookings.length ? (
                  <div className="space-y-1.5">
                    {history.bookings.map((b) => {
                      const upcoming = b.status === 'confirmed' && b.startTimeUtc >= nowMs;
                      return (
                        <div key={b.id} className="rounded-lg bg-bg/70 px-2.5 py-2 text-xs">
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate font-medium text-fg">{b.eventTitle}</span>
                            <Badge tone={b.status === 'cancelled' ? 'danger' : upcoming ? 'success' : 'neutral'}>
                              {b.status === 'cancelled' ? 'Cancelled' : upcoming ? 'Upcoming' : 'Past'}
                            </Badge>
                          </div>
                          <div className="mt-0.5 text-[11px] text-muted">
                            {new Date(b.startTimeUtc).toLocaleString(undefined, {
                              month: 'short',
                              day: 'numeric',
                              year: 'numeric',
                              hour: 'numeric',
                              minute: '2-digit',
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-faint">No bookings with this contact yet.</p>
                )}
              </div>

              {/* 3. Documents & NDAs */}
              <div className="rounded-xl border border-border bg-surface p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                    <FileSignature className="h-3.5 w-3.5 text-muted" />
                    Documents & NDAs
                  </span>
                  <button
                    type="button"
                    onClick={() => navigate('/esign')}
                    className="inline-flex items-center gap-0.5 text-[11px] text-primary-text hover:underline"
                  >
                    E-Sign <ExternalLink className="h-2.5 w-2.5" />
                  </button>
                </div>
                {history?.documents.length ? (
                  <div className="space-y-1.5">
                    {history.documents.map((doc) => (
                      <div key={doc.id} className="rounded-lg bg-bg/70 px-2.5 py-2 text-xs">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="truncate font-medium text-fg">{doc.templateTitle}</span>
                          <Badge tone={docStatusTone(doc.status)}>{doc.status}</Badge>
                        </div>
                        <div className="mt-0.5 text-[11px] text-muted">
                          {doc.completedAt
                            ? `Signed ${listDate(doc.completedAt)}`
                            : `Sent ${listDate(doc.createdAt)}`}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-faint">No contracts or NDAs sent yet.</p>
                )}
              </div>

              {/* 4. Sent Invites */}
              <SentInvitesCard
                contactEmail={activeContact.address}
                contactName={form.fullName || activeContact.name || ''}
                contactCompany={form.company}
                isSavedCrmContact={Boolean(profileQ.data?.contact.id)}
                activeMailboxId={threadQ.data?.thread.mailboxId}
                mailboxes={mailboxes}
                invites={history?.sentInvites ?? []}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
