// Host modal inside Calendar & Booking to send a booking link OR book & email confirmed .ics
// calendar invites immediately to multiple recipients with personalized greetings & CRM auto-lookup.
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { CalendarCheck2, Link2, Plus, Send, Sparkles, Users, X } from 'lucide-react';
import { errorText, get, post } from '../../web/lib/api';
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

function defaultLocalDateTime(): { date: string; time: string } {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return { date: `${yyyy}-${mm}-${dd}`, time: '10:00' };
}

export function SendBookingInviteDialog({
  eventTypes,
  initialEventTypeId,
  defaultTimezone,
  onClose,
  onDone,
}: {
  eventTypes: BookingEventType[];
  initialEventTypeId?: number;
  defaultTimezone?: string;
  onClose: () => void;
  onDone: (summary: string) => void;
}) {
  const initialEvent = eventTypes.find((et) => et.id === initialEventTypeId) ?? eventTypes[0];
  const [eventTypeId, setEventTypeId] = useState<number>(initialEvent?.id ?? 0);
  const [mode, setMode] = useState<'send_link' | 'book_now'>('send_link');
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

  const initialDt = useMemo(() => defaultLocalDateTime(), []);
  const [bookDate, setBookDate] = useState(initialDt.date);
  const [bookTime, setBookTime] = useState(initialDt.time);
  const [guestTimezone, setGuestTimezone] = useState(defaultTimezone || 'UTC');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const crmCacheRef = useRef<Map<string, string | null>>(new Map());
  const selectedEvent = eventTypes.find((et) => et.id === eventTypeId) ?? eventTypes[0];

  // Sync default sender identity whenever the host switches Event Types in the modal.
  useEffect(() => {
    if (!selectedEvent) return;
    setSenderMode(selectedEvent.senderMode ?? 'user');
    setCompanySenderPrefix(selectedEvent.companySenderPrefix ?? DEFAULT_COMPANY_SENDER_PREFIX);
  }, [selectedEvent]);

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
    () => [...new Set([defaultTimezone || 'UTC', ...COMMON_TIMEZONES])],
    [defaultTimezone],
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
    if (!selectedEvent) {
      setError('Select an event type first.');
      return;
    }

    let startIso: string | undefined;
    if (mode === 'book_now') {
      if (!bookDate || !bookTime) {
        setError('Please choose both a date and time.');
        return;
      }
      const parsed = new Date(`${bookDate}T${bookTime}:00`);
      if (Number.isNaN(parsed.getTime())) {
        setError('Please enter a valid date and time.');
        return;
      }
      startIso = parsed.toISOString();
    }

    setBusy(true);
    try {
      const res = await post<{
        mode: 'send_link' | 'book_now';
        bookingUrl: string;
        sentCount: number;
        failedRecipients: Array<{ email: string; error: string }>;
        booking?: BookingConfirmation;
      }>('/booking/send-invite', {
        eventTypeId: selectedEvent.id,
        mode,
        recipients: merged.map((r) => ({
          email: r.email,
          ...(r.name.trim() ? { name: r.name.trim() } : {}),
        })),
        subject: subject.trim() || undefined,
        message: message.trim() || undefined,
        startIso,
        guestTimezone,
        guestNotes: mode === 'book_now' ? message.trim() || undefined : undefined,
        senderMode,
        companySenderPrefix: senderMode === 'company' ? (companySenderPrefix.trim() || DEFAULT_COMPANY_SENDER_PREFIX) : undefined,
      });

      if (res.failedRecipients.length > 0 && res.sentCount === 0) {
        setError(`Could not deliver invite email: ${res.failedRecipients[0].error}`);
        setBusy(false);
        return;
      }
      const label =
        res.mode === 'book_now'
          ? `Confirmed & emailed .ics invite to ${res.sentCount}/${merged.length} recipient${merged.length === 1 ? '' : 's'}`
          : `Sent booking link to ${res.sentCount}/${merged.length} recipient${merged.length === 1 ? '' : 's'}`;
      onDone(label);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      size="lg"
      onClose={onClose}
      title="Send Booking / Invite"
      description="Email a personalized booking link or book and dispatch confirmed .ics calendar invites to one or more recipients."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="send-booking-invite-form" icon={<Send className="h-3.5 w-3.5" />} loading={busy}>
            {mode === 'book_now' ? 'Book & Send .ics Invite Now' : 'Send Booking Link'}
          </Button>
        </>
      }
    >
      <form id="send-booking-invite-form" onSubmit={submit} className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}

        <Field label="Event type">
          <Select value={eventTypeId} onChange={(e) => setEventTypeId(Number(e.target.value))}>
            {eventTypes.map((et) => (
              <option key={et.id} value={et.id}>
                {et.title} ({et.durationMinutes} min · {et.mailboxAddress})
              </option>
            ))}
          </Select>
        </Field>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => setMode('send_link')}
            className={`flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors ${
              mode === 'send_link' ? 'border-primary bg-primary-soft/60' : 'border-border bg-surface hover:border-border-strong'
            }`}
          >
            <Link2 className={`mt-0.5 h-4 w-4 shrink-0 ${mode === 'send_link' ? 'text-primary-text' : 'text-faint'}`} />
            <div>
              <div className="text-xs font-semibold">Send Booking Link</div>
              <div className="mt-0.5 text-[11px] text-muted">Email your booking invitation &amp; link so recipients pick a slot.</div>
            </div>
          </button>
          <button
            type="button"
            onClick={() => setMode('book_now')}
            className={`flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors ${
              mode === 'book_now' ? 'border-primary bg-primary-soft/60' : 'border-border bg-surface hover:border-border-strong'
            }`}
          >
            <CalendarCheck2 className={`mt-0.5 h-4 w-4 shrink-0 ${mode === 'book_now' ? 'text-primary-text' : 'text-faint'}`} />
            <div>
              <div className="text-xs font-semibold">Book &amp; Send Confirmed Invite Now</div>
              <div className="mt-0.5 text-[11px] text-muted">Pick a time now and immediately email the .ics invite to everyone.</div>
            </div>
          </button>
        </div>

        {selectedEvent && (
          <SenderIdentityField
            senderMode={senderMode}
            onSenderModeChange={setSenderMode}
            companySenderPrefix={companySenderPrefix}
            onCompanySenderPrefixChange={setCompanySenderPrefix}
            mailboxAddress={selectedEvent.mailboxAddress}
            hostName={selectedEvent.hostName}
            brandLabel={selectedEvent.mailboxBrandLabel}
          />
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

        {mode === 'send_link' && selectedEvent && (
          <>
            <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-2/60 px-3 py-2 text-xs text-muted">
              <Users className="h-3.5 w-3.5 shrink-0 text-faint" />
              <span className="truncate">
                Link included: <span className="font-mono text-primary-text">{selectedEvent.bookingUrl}</span>
              </span>
            </div>
            <Field label="Email subject (optional)">
              <Input
                value={subject}
                maxLength={160}
                onChange={(e) => setSubject(e.target.value)}
                placeholder={`Book a time: ${selectedEvent.title} (${selectedEvent.durationMinutes} min)`}
              />
            </Field>
          </>
        )}

        {mode === 'book_now' && (
          <div className="grid gap-3 rounded-xl border border-border bg-surface-2/40 p-3.5 sm:grid-cols-3">
            <Field label="Date">
              <Input type="date" value={bookDate} onChange={(e) => setBookDate(e.target.value)} required />
            </Field>
            <Field label="Start time">
              <Input type="time" value={bookTime} onChange={(e) => setBookTime(e.target.value)} required />
            </Field>
            <Field label="Display timezone">
              <Select value={guestTimezone} onChange={(e) => setGuestTimezone(e.target.value)}>
                {tzOptions.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        )}

        <Field label={mode === 'book_now' ? 'Meeting notes (optional)' : 'Personal note (optional)'}>
          <Textarea
            rows={3}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={
              mode === 'book_now'
                ? 'Agenda or prep details included in the confirmation email and .ics invite...'
                : 'Looking forward to connecting — feel free to pick any open time that works for your team.'
            }
          />
        </Field>
      </form>
    </Dialog>
  );
}
