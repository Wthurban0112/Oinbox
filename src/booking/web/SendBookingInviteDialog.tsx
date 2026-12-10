// Host modal inside Calendar & Booking to send a booking link OR book & email confirmed .ics
// calendar invites immediately to multiple recipients at once.
import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { CalendarCheck2, Link2, Send, Users, X } from 'lucide-react';
import { errorText, post } from '../../web/lib/api';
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
import { SenderIdentityField } from './SenderIdentityField';

function defaultLocalDateTime(): { date: string; time: string } {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return { date: `${yyyy}-${mm}-${dd}`, time: '10:00' };
}

function parseEmailTokens(raw: string): string[] {
  return raw
    .split(/[,;\n\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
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

  const [recipients, setRecipients] = useState<string[]>([]);
  const [recipientDraft, setRecipientDraft] = useState('');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');

  const initialDt = useMemo(() => defaultLocalDateTime(), []);
  const [bookDate, setBookDate] = useState(initialDt.date);
  const [bookTime, setBookTime] = useState(initialDt.time);
  const [guestTimezone, setGuestTimezone] = useState(defaultTimezone || 'UTC');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const selectedEvent = eventTypes.find((et) => et.id === eventTypeId) ?? eventTypes[0];

  // Sync default sender identity whenever the host switches Event Types in the modal.
  useEffect(() => {
    if (!selectedEvent) return;
    setSenderMode(selectedEvent.senderMode ?? 'user');
    setCompanySenderPrefix(selectedEvent.companySenderPrefix ?? DEFAULT_COMPANY_SENDER_PREFIX);
  }, [selectedEvent]);

  const tzOptions = useMemo(
    () => [...new Set([defaultTimezone || 'UTC', ...COMMON_TIMEZONES])],
    [defaultTimezone],
  );

  const commitDraftTokens = (rawValue: string) => {
    const tokens = parseEmailTokens(rawValue);
    if (!tokens.length) return;
    setRecipients((prev) => {
      const next = [...prev];
      for (const t of tokens) {
        if (!next.includes(t) && next.length < 20) next.push(t);
      }
      return next;
    });
    setRecipientDraft('');
  };

  const onRecipientKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
      e.preventDefault();
      commitDraftTokens(recipientDraft);
    } else if (e.key === 'Backspace' && !recipientDraft && recipients.length > 0) {
      setRecipients((prev) => prev.slice(0, -1));
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    const merged = [...recipients];
    for (const t of parseEmailTokens(recipientDraft)) {
      if (!merged.includes(t)) merged.push(t);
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
        recipients: merged,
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
      description="Email a booking link or book and dispatch confirmed .ics calendar invites to multiple recipients at once."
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
          hint="Press Enter or comma to add multiple emails, or paste a comma-separated list (up to 20)."
        >
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 focus-within:border-primary">
            {recipients.map((email) => (
              <Badge key={email} tone="primary">
                <span className="inline-flex items-center gap-1">
                  {email}
                  <button
                    type="button"
                    aria-label={`Remove ${email}`}
                    onClick={() => setRecipients((prev) => prev.filter((x) => x !== email))}
                    className="rounded hover:opacity-75"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              </Badge>
            ))}
            <input
              type="text"
              value={recipientDraft}
              onChange={(e) => setRecipientDraft(e.target.value)}
              onKeyDown={onRecipientKeyDown}
              onBlur={() => commitDraftTokens(recipientDraft)}
              placeholder={recipients.length ? 'Add another email…' : 'alex@client.com, jordan@client.com'}
              className="min-w-[180px] flex-1 bg-transparent py-1 text-[13px] text-fg outline-none placeholder:text-faint"
            />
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
