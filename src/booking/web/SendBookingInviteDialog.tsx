// Host modal inside Calendar & Booking with a two-tab mode switcher:
//   Tab 1: Send Booking Link (recipients pick a time on the host's booking page)
//   Tab 2: Direct Calendar Invite (skips booking link, blocks the slot, and sends .ics immediately)
// Both modes share personalized recipient greetings with CRM auto-lookup and Send as User / Send as Company identity.
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { CalendarCheck2, Clock, Link2, MapPin, Plus, Send, Sparkles, Users, X } from 'lucide-react';
import { errorText, get, post } from '../../web/lib/api';
import type { Mailbox } from '../../web/lib/types';
import { Button } from '../../web/components/ui/button';
import { Field, Input, Select, Textarea } from '../../web/components/ui/form';
import { Alert, Badge } from '../../web/components/ui/misc';
import { Dialog } from '../../web/components/ui/overlay';
import {
  COMMON_TIMEZONES,
  DEFAULT_COMPANY_SENDER_PREFIX,
  type BookingConfirmation,
  type BookingEventType,
  type BookingSenderMode,
} from '../shared/types';
import { parseNamedRecipientString } from '../shared/recipients';
import { SenderIdentityField } from './SenderIdentityField';

interface RecipientItem {
  email: string;
  name: string;
  fromCrm?: boolean;
}

const SIMPLE_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const DURATION_PRESETS = [15, 30, 45, 60] as const;

function defaultDateInTz(tz: string): { date: string; time: string } {
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(tomorrow);
    const map: Record<string, string> = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = p.value;
    }
    if (map.year && map.month && map.day) {
      return { date: `${map.year}-${map.month}-${map.day}`, time: '10:00' };
    }
  } catch {
    // Fall back to local clock if timezone string is unavailable.
  }
  const yyyy = tomorrow.getFullYear();
  const mm = String(tomorrow.getMonth() + 1).padStart(2, '0');
  const dd = String(tomorrow.getDate()).padStart(2, '0');
  return { date: `${yyyy}-${mm}-${dd}`, time: '10:00' };
}

export function SendBookingInviteDialog({
  eventTypes,
  mailboxes = [],
  initialEventTypeId,
  initialMode,
  defaultTimezone,
  onClose,
  onDone,
}: {
  eventTypes: BookingEventType[];
  mailboxes?: Mailbox[];
  initialEventTypeId?: number;
  initialMode?: 'send_link' | 'direct_invite';
  defaultTimezone?: string;
  onClose: () => void;
  onDone: (summary: string) => void;
}) {
  const sendableMailboxes = useMemo(() => mailboxes.filter((m) => m.canSend), [mailboxes]);
  const initialEvent = eventTypes.find((et) => et.id === initialEventTypeId) ?? eventTypes[0];

  const [mode, setMode] = useState<'send_link' | 'direct_invite'>(
    initialMode ?? (eventTypes.length > 0 ? 'send_link' : 'direct_invite'),
  );

  // Tab 1 (Send Booking Link) event type selection
  const [eventTypeId, setEventTypeId] = useState<number>(initialEvent?.id ?? 0);

  // Tab 2 (Direct Calendar Invite) fields
  const [quickFillEventId, setQuickFillEventId] = useState<string>(initialEventTypeId ? String(initialEventTypeId) : '');
  const [directMailboxId, setDirectMailboxId] = useState<number>(
    initialEvent?.mailboxId ?? sendableMailboxes[0]?.id ?? 0,
  );
  const [meetingTitle, setMeetingTitle] = useState<string>(initialEventTypeId && initialEvent ? initialEvent.title : '');
  const initialDuration = initialEventTypeId && initialEvent ? initialEvent.durationMinutes : 30;
  const [durationMinutes, setDurationMinutes] = useState<number>(initialDuration);
  const [customDurationMode, setCustomDurationMode] = useState<boolean>(
    !DURATION_PRESETS.includes(initialDuration as (typeof DURATION_PRESETS)[number]),
  );
  const [location, setLocation] = useState<string>(initialEventTypeId && initialEvent ? initialEvent.locationValue : '');

  const hostTz = defaultTimezone || 'UTC';
  const initialDt = useMemo(() => defaultDateInTz(hostTz), [hostTz]);
  const [bookDate, setBookDate] = useState(initialDt.date);
  const [bookTime, setBookTime] = useState(initialDt.time);
  const [timezone, setTimezone] = useState(hostTz);

  // Shared Sender Identity, Recipients, Subject (Tab 1), and Notes / Agenda
  const [senderMode, setSenderMode] = useState<BookingSenderMode>(initialEvent?.senderMode ?? 'user');
  const [companySenderPrefix, setCompanySenderPrefix] = useState<string>(
    initialEvent?.companySenderPrefix ?? DEFAULT_COMPANY_SENDER_PREFIX,
  );
  const [recipients, setRecipients] = useState<RecipientItem[]>([]);
  const [nameDraft, setNameDraft] = useState('');
  const [nameDraftFromCrm, setNameDraftFromCrm] = useState(false);
  const [emailDraft, setEmailDraft] = useState('');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const crmCacheRef = useRef<Map<string, string | null>>(new Map());
  const selectedEvent = eventTypes.find((et) => et.id === eventTypeId) ?? eventTypes[0];
  const activeDirectMailbox =
    sendableMailboxes.find((m) => m.id === directMailboxId) ??
    sendableMailboxes[0] ??
    null;

  // Sync sender identity defaults when switching Event Types on Tab 1.
  useEffect(() => {
    if (mode !== 'send_link' || !selectedEvent) return;
    setSenderMode(selectedEvent.senderMode ?? 'user');
    setCompanySenderPrefix(selectedEvent.companySenderPrefix ?? DEFAULT_COMPANY_SENDER_PREFIX);
  }, [mode, selectedEvent]);

  const applyQuickFillEvent = (rawId: string) => {
    setQuickFillEventId(rawId);
    if (!rawId) return;
    const found = eventTypes.find((et) => String(et.id) === rawId);
    if (!found) return;
    setMeetingTitle(found.title);
    setDurationMinutes(found.durationMinutes);
    setCustomDurationMode(!DURATION_PRESETS.includes(found.durationMinutes as (typeof DURATION_PRESETS)[number]));
    setLocation(found.locationValue);
    setDirectMailboxId(found.mailboxId);
    setSenderMode(found.senderMode ?? 'user');
    setCompanySenderPrefix(found.companySenderPrefix ?? DEFAULT_COMPANY_SENDER_PREFIX);
  };

  const lookupCrmName = async (email: string): Promise<string | null> => {
    const clean = email.trim().toLowerCase();
    if (!SIMPLE_EMAIL_RE.test(clean)) return null;
    if (crmCacheRef.current.has(clean)) return crmCacheRef.current.get(clean) ?? null;
    try {
      const res = await get<{ email: string; fullName: string | null }>(
        `/booking/contact-lookup?email=${encodeURIComponent(clean)}`,
      );
      const found = res.fullName?.trim() || null;
      crmCacheRef.current.set(clean, found);
      return found;
    } catch {
      return null;
    }
  };

  // Auto-lookup CRM contact full_name as the host types an email address into the draft input.
  useEffect(() => {
    const clean = emailDraft.trim().toLowerCase();
    if (!SIMPLE_EMAIL_RE.test(clean)) return;
    if (nameDraft.trim() && !nameDraftFromCrm) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void lookupCrmName(clean).then((found) => {
        if (cancelled) return;
        if (found) {
          setNameDraft(found);
          setNameDraftFromCrm(true);
        } else if (nameDraftFromCrm) {
          setNameDraft('');
          setNameDraftFromCrm(false);
        }
      });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [emailDraft, nameDraft, nameDraftFromCrm]);

  const tzOptions = useMemo(
    () => [...new Set([hostTz, ...COMMON_TIMEZONES])],
    [hostTz],
  );

  const enrichRecipientsFromCrm = (emailsToCheck: string[]) => {
    for (const addr of emailsToCheck) {
      void lookupCrmName(addr).then((found) => {
        if (!found) return;
        setRecipients((prev) =>
          prev.map((r) => (r.email === addr && !r.name.trim() ? { ...r, name: found, fromCrm: true } : r)),
        );
      });
    }
  };

  const commitDraftEntry = (rawEmail = emailDraft, rawName = nameDraft, fromCrm = nameDraftFromCrm) => {
    const trimmedEmail = rawEmail.trim();
    if (!trimmedEmail) return;
    const parsed = parseNamedRecipientString(trimmedEmail);
    if (!parsed.length) return;

    const cleanDraftName = rawName.trim();
    const toLookup: string[] = [];

    setRecipients((prev) => {
      const next = [...prev];
      for (let i = 0; i < parsed.length; i++) {
        const item = parsed[i];
        const effectiveName = item.name || (parsed.length === 1 ? cleanDraftName : '');
        const idx = next.findIndex((r) => r.email === item.email);
        if (idx >= 0) {
          if (!next[idx].name && effectiveName) {
            next[idx] = { ...next[idx], name: effectiveName, fromCrm: !item.name && fromCrm };
          }
        } else if (next.length < 20) {
          next.push({
            email: item.email,
            name: effectiveName,
            fromCrm: !item.name && Boolean(effectiveName) && fromCrm,
          });
          if (!effectiveName) toLookup.push(item.email);
        }
      }
      return next;
    });

    setEmailDraft('');
    setNameDraft('');
    setNameDraftFromCrm(false);
    if (toLookup.length) enrichRecipientsFromCrm(toLookup);
  };

  const onEmailKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
      e.preventDefault();
      commitDraftEntry();
    } else if (e.key === 'Backspace' && !emailDraft && !nameDraft && recipients.length > 0) {
      setRecipients((prev) => prev.slice(0, -1));
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');

    const merged: RecipientItem[] = [...recipients];
    if (emailDraft.trim()) {
      const parsed = parseNamedRecipientString(emailDraft.trim());
      if (!parsed.length) {
        setError(`Enter a valid email address (or "Full Name <email@domain.com>"): "${emailDraft.trim()}"`);
        return;
      }
      for (const item of parsed) {
        const effectiveName = item.name || (parsed.length === 1 ? nameDraft.trim() : '');
        const existing = merged.find((r) => r.email === item.email);
        if (!existing && merged.length < 20) {
          merged.push({ email: item.email, name: effectiveName });
        } else if (existing && !existing.name && effectiveName) {
          existing.name = effectiveName;
        }
      }
    }

    if (!merged.length) {
      setError('Add at least one recipient email address.');
      return;
    }

    const formattedRecipients = merged.map((r) => ({
      email: r.email,
      ...(r.name.trim() ? { name: r.name.trim() } : {}),
    }));

    if (mode === 'direct_invite') {
      if (!meetingTitle.trim()) {
        setError('Enter a meeting title (e.g. "Project Walk-Through").');
        return;
      }
      if (!bookDate || !bookTime) {
        setError('Choose both a date and start time.');
        return;
      }
      if (!Number.isFinite(durationMinutes) || durationMinutes < 5 || durationMinutes > 480) {
        setError('Duration must be between 5 and 480 minutes.');
        return;
      }

      setBusy(true);
      try {
        const res = await post<{
          sentCount: number;
          totalRecipients: number;
          failedRecipients: Array<{ email: string; error: string }>;
          booking: BookingConfirmation;
        }>('/bookings/direct-invite', {
          mailboxId: activeDirectMailbox?.id ?? selectedEvent?.mailboxId ?? undefined,
          eventTypeId: quickFillEventId ? Number(quickFillEventId) : null,
          title: meetingTitle.trim(),
          date: bookDate,
          startTime: bookTime,
          timezone,
          durationMinutes,
          location: location.trim() || undefined,
          recipients: formattedRecipients,
          notes: message.trim() || undefined,
          senderMode,
          companySenderPrefix:
            senderMode === 'company' ? companySenderPrefix.trim() || DEFAULT_COMPANY_SENDER_PREFIX : undefined,
        });

        if (res.failedRecipients.length > 0 && res.sentCount === 0) {
          setError(`Could not deliver calendar invite: ${res.failedRecipients[0].error}`);
          setBusy(false);
          return;
        }
        const count = res.sentCount;
        onDone(`Calendar invite sent to ${count} recipient${count === 1 ? '' : 's'}`);
      } catch (err) {
        setError(errorText(err));
        setBusy(false);
      }
      return;
    }

    // Tab 1: Send Booking Link
    if (!selectedEvent) {
      setError('Create an Event Type first, or switch to Direct Calendar Invite.');
      return;
    }

    setBusy(true);
    try {
      const res = await post<{
        mode: 'send_link' | 'book_now';
        bookingUrl: string;
        sentCount: number;
        failedRecipients: Array<{ email: string; error: string }>;
      }>('/booking/send-invite', {
        eventTypeId: selectedEvent.id,
        mode: 'send_link',
        recipients: formattedRecipients,
        subject: subject.trim() || undefined,
        message: message.trim() || undefined,
        senderMode,
        companySenderPrefix:
          senderMode === 'company' ? companySenderPrefix.trim() || DEFAULT_COMPANY_SENDER_PREFIX : undefined,
      });

      if (res.failedRecipients.length > 0 && res.sentCount === 0) {
        setError(`Could not deliver invite email: ${res.failedRecipients[0].error}`);
        setBusy(false);
        return;
      }
      onDone(`Sent booking link to ${res.sentCount}/${merged.length} recipient${merged.length === 1 ? '' : 's'}`);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  // Resolve sender identity display details for the active mode.
  const senderMailboxAddress =
    mode === 'direct_invite'
      ? (activeDirectMailbox?.address ?? selectedEvent?.mailboxAddress ?? '')
      : (selectedEvent?.mailboxAddress ?? activeDirectMailbox?.address ?? '');
  const senderHostName =
    mode === 'direct_invite'
      ? (activeDirectMailbox?.displayName || selectedEvent?.hostName || activeDirectMailbox?.address || '')
      : (selectedEvent?.hostName ?? activeDirectMailbox?.displayName ?? '');
  const senderBrandLabel =
    mode === 'direct_invite'
      ? (activeDirectMailbox?.brandLabel ?? selectedEvent?.mailboxBrandLabel ?? null)
      : (selectedEvent?.mailboxBrandLabel ?? activeDirectMailbox?.brandLabel ?? null);

  return (
    <Dialog
      open
      size="lg"
      onClose={onClose}
      title="Send Booking / Invite"
      description="Email a booking link so guests pick a time, or send a direct .ics calendar invite right now."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="send-booking-invite-form" icon={<Send className="h-3.5 w-3.5" />} loading={busy}>
            {mode === 'direct_invite' ? 'Send Calendar Invite (.ics)' : 'Send Booking Link'}
          </Button>
        </>
      }
    >
      <form id="send-booking-invite-form" onSubmit={submit} className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}

        {/* Two-tab segmented mode switcher at the top of the modal */}
        <div
          role="tablist"
          aria-label="Invite mode"
          className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-surface-2/70 p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'send_link'}
            disabled={eventTypes.length === 0}
            onClick={() => {
              setMode('send_link');
              setError('');
            }}
            className={`flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
              mode === 'send_link'
                ? 'bg-surface text-fg shadow-card'
                : 'text-muted hover:text-fg'
            }`}
          >
            <Link2 className="h-3.5 w-3.5" />
            Send Booking Link
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'direct_invite'}
            onClick={() => {
              setMode('direct_invite');
              setError('');
            }}
            className={`flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold transition-all ${
              mode === 'direct_invite'
                ? 'bg-surface text-fg shadow-card'
                : 'text-muted hover:text-fg'
            }`}
          >
            <CalendarCheck2 className="h-3.5 w-3.5" />
            Direct Calendar Invite
          </button>
        </div>

        {mode === 'send_link' ? (
          <>
            <Field label="Event type">
              <Select value={eventTypeId} onChange={(e) => setEventTypeId(Number(e.target.value))}>
                {eventTypes.map((et) => (
                  <option key={et.id} value={et.id}>
                    {et.title} ({et.durationMinutes} min · {et.mailboxAddress})
                  </option>
                ))}
              </Select>
            </Field>
            {selectedEvent && (
              <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-2/60 px-3 py-2 text-xs text-muted">
                <Users className="h-3.5 w-3.5 shrink-0 text-faint" />
                <span className="truncate">
                  Link included: <span className="font-mono text-primary-text">{selectedEvent.bookingUrl}</span>
                </span>
              </div>
            )}
          </>
        ) : (
          <div className="space-y-3.5 rounded-xl border border-border bg-surface-2/35 p-3.5">
            <div className="grid gap-3 sm:grid-cols-2">
              {eventTypes.length > 0 && (
                <Field label="Quick-fill from Event Type (optional)">
                  <Select value={quickFillEventId} onChange={(e) => applyQuickFillEvent(e.target.value)}>
                    <option value="">Custom meeting (ad-hoc)</option>
                    {eventTypes.map((et) => (
                      <option key={et.id} value={String(et.id)}>
                        {et.title} ({et.durationMinutes} min)
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
              {sendableMailboxes.length > 1 && (
                <Field label="Sending mailbox" className={eventTypes.length === 0 ? 'sm:col-span-2' : ''}>
                  <Select value={directMailboxId} onChange={(e) => setDirectMailboxId(Number(e.target.value))}>
                    {sendableMailboxes.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.displayName ? `${m.displayName} <${m.address}>` : m.address}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
            </div>

            <Field label="Meeting title">
              <Input
                value={meetingTitle}
                onChange={(e) => setMeetingTitle(e.target.value)}
                placeholder="Project Walk-Through"
                maxLength={160}
                required
              />
            </Field>

            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Date">
                <Input type="date" value={bookDate} onChange={(e) => setBookDate(e.target.value)} required />
              </Field>
              <Field label="Start time">
                <Input type="time" value={bookTime} onChange={(e) => setBookTime(e.target.value)} required />
              </Field>
              <Field label={`Timezone (${hostTz})`}>
                <Select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
                  {tzOptions.map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>

            <Field label="Duration">
              <div className="flex flex-wrap items-center gap-1.5">
                {DURATION_PRESETS.map((mins) => {
                  const active = !customDurationMode && durationMinutes === mins;
                  return (
                    <button
                      key={mins}
                      type="button"
                      onClick={() => {
                        setCustomDurationMode(false);
                        setDurationMinutes(mins);
                      }}
                      className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                        active
                          ? 'border-primary bg-primary-soft text-primary-text'
                          : 'border-border bg-surface text-muted hover:border-border-strong hover:text-fg'
                      }`}
                    >
                      <Clock className="h-3 w-3" />
                      {mins} min
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => setCustomDurationMode(true)}
                  className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    customDurationMode
                      ? 'border-primary bg-primary-soft text-primary-text'
                      : 'border-border bg-surface text-muted hover:border-border-strong hover:text-fg'
                  }`}
                >
                  Custom
                </button>
                {customDurationMode && (
                  <div className="flex items-center gap-1.5">
                    <Input
                      type="number"
                      min={5}
                      max={480}
                      value={durationMinutes}
                      onChange={(e) => setDurationMinutes(Number(e.target.value))}
                      className="h-8 w-24 text-xs"
                      aria-label="Custom duration in minutes"
                      required
                    />
                    <span className="text-xs text-muted">min</span>
                  </div>
                )}
              </div>
            </Field>

            <Field label="Location / Meeting link (optional)">
              <div className="relative">
                <MapPin className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
                <Input
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                  placeholder="https://meet.google.com/..., Zoom link, phone number, or office address"
                  maxLength={500}
                  className="pl-8"
                />
              </div>
            </Field>
          </div>
        )}

        <Field
          label="Recipients"
          hint='Add a Full Name & Email (or paste "John Doe <john@example.com>, jane@example.com"). Known CRM contacts auto-fill their name for a personal greeting ("Hi John Doe,").'
        >
          <div className="space-y-2">
            {recipients.length > 0 && (
              <div className="space-y-1.5 rounded-lg border border-border bg-surface-2/40 p-2">
                {recipients.map((r) => (
                  <div
                    key={r.email}
                    className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-surface px-2.5 py-1.5 text-xs"
                  >
                    <input
                      type="text"
                      value={r.name}
                      onChange={(e) => {
                        const val = e.target.value;
                        setRecipients((prev) =>
                          prev.map((x) => (x.email === r.email ? { ...x, name: val, fromCrm: false } : x)),
                        );
                      }}
                      placeholder="Full Name (optional)"
                      aria-label={`Full name for ${r.email}`}
                      className="min-w-[130px] flex-1 bg-transparent text-[12.5px] font-medium text-fg outline-none placeholder:font-normal placeholder:text-faint"
                    />
                    <span className="truncate font-mono text-[11.5px] text-muted">{r.email}</span>
                    {r.fromCrm && r.name && (
                      <Badge tone="primary">
                        <span className="inline-flex items-center gap-0.5">
                          <Sparkles className="h-2.5 w-2.5" />
                          CRM
                        </span>
                      </Badge>
                    )}
                    <button
                      type="button"
                      aria-label={`Remove ${r.email}`}
                      onClick={() => setRecipients((prev) => prev.filter((x) => x.email !== r.email))}
                      className="rounded p-0.5 text-faint hover:bg-surface-2 hover:text-fg"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="grid gap-2 sm:grid-cols-[1fr_1.35fr_auto]">
              <div className="relative">
                <Input
                  value={nameDraft}
                  onChange={(e) => {
                    setNameDraft(e.target.value);
                    setNameDraftFromCrm(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && emailDraft.trim()) {
                      e.preventDefault();
                      commitDraftEntry();
                    }
                  }}
                  placeholder="Full Name (e.g. John Doe)"
                  maxLength={120}
                />
                {nameDraftFromCrm && nameDraft && (
                  <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded bg-primary-soft px-1.5 py-0.5 text-[10px] font-medium text-primary-text">
                    CRM
                  </span>
                )}
              </div>
              <Input
                value={emailDraft}
                onChange={(e) => setEmailDraft(e.target.value)}
                onKeyDown={onEmailKeyDown}
                placeholder='john@example.com or "John Doe <john@example.com>"'
              />
              <Button
                type="button"
                size="sm"
                icon={<Plus className="h-3.5 w-3.5" />}
                disabled={!emailDraft.trim() || recipients.length >= 20}
                onClick={() => commitDraftEntry()}
              >
                Add
              </Button>
            </div>
          </div>
        </Field>

        {senderMailboxAddress && (
          <SenderIdentityField
            senderMode={senderMode}
            onSenderModeChange={setSenderMode}
            companySenderPrefix={companySenderPrefix}
            onCompanySenderPrefixChange={setCompanySenderPrefix}
            mailboxAddress={senderMailboxAddress}
            hostName={senderHostName}
            brandLabel={senderBrandLabel}
          />
        )}

        {mode === 'send_link' && selectedEvent && (
          <Field label="Email subject (optional)">
            <Input
              value={subject}
              maxLength={160}
              onChange={(e) => setSubject(e.target.value)}
              placeholder={`Book a time: ${selectedEvent.title} (${selectedEvent.durationMinutes} min)`}
            />
          </Field>
        )}

        <Field label={mode === 'direct_invite' ? 'Note / Agenda (optional)' : 'Personal note (optional)'}>
          <Textarea
            rows={3}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={
              mode === 'direct_invite'
                ? 'Agenda or prep details included in the email body and .ics calendar description...'
                : 'Looking forward to connecting — feel free to pick any open time that works for your team.'
            }
          />
        </Field>
      </form>
    </Dialog>
  );
}
