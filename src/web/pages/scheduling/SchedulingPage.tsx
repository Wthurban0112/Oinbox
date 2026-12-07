import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Calendar, CalendarPlus, Clock, Copy, Download, ExternalLink, Globe, MapPin, Pencil, Trash2, Users, XCircle } from 'lucide-react';
import { del, errorText, get, patch, post } from '../../lib/api';
import { useAction, useInvalidate } from '../../lib/hooks';
import { copyText } from '../../lib/utils';
import type { Mailbox } from '../../lib/types';
import { Button } from '../../components/ui/button';
import { Field, Input, Select, Switch, Textarea } from '../../components/ui/form';
import { Alert, Badge, Card, EmptyState, PageHeader, PageSpinner, StatusPill } from '../../components/ui/misc';
import { ConfirmDialog, Dialog, useToast } from '../../components/ui/overlay';

interface AvailabilityRule {
  dayOfWeek: number;
  startMin: number;
  endMin: number;
}

interface BookingType {
  id: number;
  mailboxId: number;
  mailboxAddress: string;
  hostName: string;
  slug: string;
  title: string;
  description: string;
  durationMin: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  minNoticeMin: number;
  maxDaysAhead: number;
  timezone: string;
  location: string;
  active: boolean;
  rules: AvailabilityRule[];
  upcomingCount: number;
  publicUrl: string;
  createdAt: number;
}

interface HostBooking {
  id: number;
  bookingTypeId: number;
  bookingTypeTitle: string;
  bookingTypeSlug: string;
  location: string;
  timezone: string;
  guestName: string;
  guestEmail: string;
  guestTimezone: string;
  notes: string;
  startAt: number;
  endAt: number;
  startIso: string;
  endIso: string;
  status: 'confirmed' | 'cancelled';
  icsSent: boolean;
  icsDownloadUrl: string;
  cancelReason: string | null;
  createdAt: number;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const TIMEZONES = [
  'UTC',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Toronto',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
];

function minToTime(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function timeToMin(val: string): number {
  const [h, m] = val.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function formatBookingTime(startAt: number, endAt: number, tz: string): string {
  try {
    const d = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(startAt));
    const t = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
    return `${d} · ${t.format(new Date(startAt))} – ${t.format(new Date(endAt))}`;
  } catch {
    return new Date(startAt).toLocaleString();
  }
}

export default function SchedulingPage() {
  const [tab, setTab] = useState<'types' | 'bookings'>('types');
  const [bookingScope, setBookingScope] = useState<'upcoming' | 'past'>('upcoming');
  const [editing, setEditing] = useState<BookingType | 'new' | null>(null);
  const [deleting, setDeleting] = useState<BookingType | null>(null);
  const [cancelling, setCancelling] = useState<HostBooking | null>(null);

  const toast = useToast();
  const invalidate = useInvalidate();
  const { run, busy } = useAction();

  const typesQ = useQuery({ queryKey: ['scheduling', 'types'], queryFn: () => get<{ types: BookingType[] }>('/scheduling/types') });
  const bookingsQ = useQuery({
    queryKey: ['scheduling', 'bookings', bookingScope],
    queryFn: () => get<{ bookings: HostBooking[] }>(`/scheduling/bookings?scope=${bookingScope}`),
  });
  const mailboxesQ = useQuery({ queryKey: ['mailboxes'], queryFn: () => get<Mailbox[]>('/mailboxes') });

  const refresh = () => invalidate(['scheduling', 'types'], ['scheduling', 'bookings', 'upcoming'], ['scheduling', 'bookings', 'past']);

  const types = typesQ.data?.types ?? [];
  const bookings = bookingsQ.data?.bookings ?? [];
  const mailboxes = mailboxesQ.data ?? [];

  const fullPublicLink = (slug: string) => `${window.location.origin}/book/${slug}`;

  return (
    <div className="h-full overflow-y-auto bg-bg">
      <div className="mx-auto flex max-w-5xl flex-col gap-5 px-5 py-6">
        <PageHeader
          title="Scheduling & Booking"
          description="Publish /book/... links backed by D1 availability rules, automatic .ics email confirmations, and AI calendar tools."
          actions={
            <Button variant="primary" size="sm" icon={<CalendarPlus className="h-4 w-4" />} onClick={() => setEditing('new')} disabled={!mailboxes.length}>
              New booking type
            </Button>
          }
        />

        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setTab('types')}
              className={`rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors ${
                tab === 'types' ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg'
              }`}
            >
              Booking types ({types.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('bookings')}
              className={`rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors ${
                tab === 'bookings' ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg'
              }`}
            >
              Bookings ({bookings.length})
            </button>
          </div>
          {tab === 'bookings' && (
            <div className="flex items-center gap-1.5">
              <Button size="xs" variant={bookingScope === 'upcoming' ? 'primary' : undefined} onClick={() => setBookingScope('upcoming')}>
                Upcoming
              </Button>
              <Button size="xs" variant={bookingScope === 'past' ? 'primary' : undefined} onClick={() => setBookingScope('past')}>
                Past &amp; cancelled
              </Button>
            </div>
          )}
        </div>

        {tab === 'types' ? (
          typesQ.isLoading ? (
            <PageSpinner />
          ) : types.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Calendar />}
                title="No booking types yet"
                action={
                  <Button variant="primary" size="sm" icon={<CalendarPlus className="h-4 w-4" />} onClick={() => setEditing('new')} disabled={!mailboxes.length}>
                    Create your first booking link
                  </Button>
                }
              >
                Create an event type (like a 30-min Intro Call) to publish a public /book/... link and let the AI Assistant check your availability.
              </EmptyState>
            </Card>
          ) : (
            <div className="grid gap-3.5 sm:grid-cols-2">
              {types.map((bt) => (
                <Card key={bt.id} className="flex flex-col gap-3 p-5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="truncate text-sm font-semibold">{bt.title}</h3>
                        <StatusPill tone={bt.active ? 'success' : 'neutral'}>{bt.active ? 'Active' : 'Paused'}</StatusPill>
                      </div>
                      <div className="mt-1 truncate font-mono text-xs text-primary-text">/book/{bt.slug}</div>
                    </div>
                    <Switch
                      checked={bt.active}
                      onChange={(active) =>
                        run(`toggle-${bt.id}`, () => patch(`/scheduling/types/${bt.id}`, { active }).then(refresh), active ? 'Booking link enabled' : 'Booking link paused')
                      }
                      label={`Toggle ${bt.title}`}
                    />
                  </div>

                  {bt.description && <p className="line-clamp-2 text-xs text-muted">{bt.description}</p>}

                  <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-muted">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3.5 w-3.5 text-faint" />
                      {bt.durationMin} min
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Globe className="h-3.5 w-3.5 text-faint" />
                      {bt.timezone}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Users className="h-3.5 w-3.5 text-faint" />
                      {bt.upcomingCount} upcoming
                    </span>
                    {bt.location && (
                      <span className="inline-flex items-center gap-1">
                        <MapPin className="h-3.5 w-3.5 text-faint" />
                        <span className="max-w-44 truncate">{bt.location}</span>
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap gap-1">
                    {DAYS.map((label, dow) => {
                      const has = bt.rules.some((r) => r.dayOfWeek === dow);
                      return (
                        <span key={label} className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${has ? 'bg-primary-soft text-primary-text' : 'bg-surface-2 text-faint'}`}>
                          {label}
                        </span>
                      );
                    })}
                  </div>

                  <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-border pt-3">
                    <Button
                      size="xs"
                      icon={<Copy className="h-3.5 w-3.5" />}
                      onClick={() => {
                        void copyText(fullPublicLink(bt.slug));
                        toast.success('Public booking link copied');
                      }}
                    >
                      Copy link
                    </Button>
                    <a
                      href={`/book/${bt.slug}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-border bg-surface px-2.5 text-xs font-medium text-fg shadow-card hover:border-border-strong"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      Preview
                    </a>
                    <div className="flex-1" />
                    <Button size="xs" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditing(bt)}>
                      Edit
                    </Button>
                    <Button size="xs" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5 text-danger" />} onClick={() => setDeleting(bt)} aria-label="Delete" />
                  </div>
                </Card>
              ))}
            </div>
          )
        ) : bookingsQ.isLoading ? (
          <PageSpinner />
        ) : bookings.length === 0 ? (
          <Card>
            <EmptyState icon={<Calendar />} title={bookingScope === 'upcoming' ? 'No upcoming bookings' : 'No past bookings'}>
              Share your /book/... link or ask the AI Assistant in Mail to propose open meeting slots.
            </EmptyState>
          </Card>
        ) : (
          <div className="flex flex-col gap-3">
            {bookings.map((b) => (
              <Card key={b.id} className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
                <div className="min-w-56 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold">{b.bookingTypeTitle}</span>
                    <StatusPill tone={b.status === 'confirmed' ? 'success' : 'danger'}>{b.status === 'confirmed' ? 'Confirmed' : 'Cancelled'}</StatusPill>
                    {b.icsSent && <Badge tone="primary">.ics emailed</Badge>}
                  </div>
                  <div className="text-xs text-fg">{formatBookingTime(b.startAt, b.endAt, b.timezone)}</div>
                  <div className="text-xs text-muted">
                    Guest: <strong className="font-medium text-fg">{b.guestName}</strong> ({b.guestEmail})
                    {b.location ? ` · ${b.location}` : ''}
                  </div>
                  {b.notes && <div className="text-xs text-muted">Notes: {b.notes}</div>}
                  {b.cancelReason && <div className="text-xs text-danger">Cancel reason: {b.cancelReason}</div>}
                </div>
                <div className="flex items-center gap-2">
                  <a
                    href={b.icsDownloadUrl}
                    download="invite.ics"
                    className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-border bg-surface px-2.5 text-xs font-medium text-fg shadow-card hover:border-border-strong"
                  >
                    <Download className="h-3.5 w-3.5" />
                    .ics
                  </a>
                  {b.status === 'confirmed' && (
                    <Button size="xs" variant="danger" icon={<XCircle className="h-3.5 w-3.5" />} onClick={() => setCancelling(b)}>
                      Cancel
                    </Button>
                  )}
                </div>
              </Card>
            ))}
          </div>
        )}

        {editing && (
          <BookingTypeDialog
            initial={editing === 'new' ? null : editing}
            mailboxes={mailboxes}
            onClose={() => setEditing(null)}
            onSaved={() => {
              setEditing(null);
              refresh();
            }}
          />
        )}

        <ConfirmDialog
          open={Boolean(deleting)}
          danger
          icon={<Trash2 />}
          onClose={() => setDeleting(null)}
          title={`Delete "${deleting?.title}"?`}
          confirmLabel="Delete"
          loading={busy === 'delete-bt'}
          onConfirm={() =>
            deleting &&
            run(
              'delete-bt',
              () =>
                del(`/scheduling/types/${deleting.id}`).then(() => {
                  setDeleting(null);
                  refresh();
                }),
              'Booking type deleted',
            )
          }
        >
          This removes the public /book/{deleting?.slug} page and its stored bookings.
        </ConfirmDialog>

        <ConfirmDialog
          open={Boolean(cancelling)}
          danger
          icon={<XCircle />}
          onClose={() => setCancelling(null)}
          title={`Cancel booking with ${cancelling?.guestName}?`}
          confirmLabel="Cancel booking"
          loading={busy === 'cancel-booking'}
          onConfirm={() =>
            cancelling &&
            run(
              'cancel-booking',
              () =>
                post(`/scheduling/bookings/${cancelling.id}/cancel`, { reason: 'Cancelled by host' }).then(() => {
                  setCancelling(null);
                  refresh();
                }),
              'Booking cancelled and .ics update sent',
            )
          }
        >
          A cancellation calendar invite (.ics) will be emailed to {cancelling?.guestEmail}.
        </ConfirmDialog>
      </div>
    </div>
  );
}

function BookingTypeDialog({
  initial,
  mailboxes,
  onClose,
  onSaved,
}: {
  initial: BookingType | null;
  mailboxes: Mailbox[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const detectedTz = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  })();

  const [title, setTitle] = useState(initial?.title ?? '30-min Intro Call');
  const [slug, setSlug] = useState(initial?.slug ?? 'intro-30m');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [mailboxId, setMailboxId] = useState<number>(initial?.mailboxId ?? mailboxes[0]?.id ?? 0);
  const [durationMin, setDurationMin] = useState(String(initial?.durationMin ?? 30));
  const [timezone, setTimezone] = useState(initial?.timezone ?? detectedTz);
  const [location, setLocation] = useState(initial?.location ?? '');
  const [minNoticeMin, setMinNoticeMin] = useState(String(initial?.minNoticeMin ?? 60));
  const [bufferAfterMin, setBufferAfterMin] = useState(String(initial?.bufferAfterMin ?? 10));
  const [maxDaysAhead, setMaxDaysAhead] = useState(String(initial?.maxDaysAhead ?? 30));

  const [daySchedule, setDaySchedule] = useState<Array<{ enabled: boolean; start: string; end: string }>>(() =>
    DAYS.map((_, dow) => {
      if (initial) {
        const match = initial.rules.find((r) => r.dayOfWeek === dow);
        return match ? { enabled: true, start: minToTime(match.startMin), end: minToTime(match.endMin) } : { enabled: false, start: '09:00', end: '17:00' };
      }
      return { enabled: dow >= 1 && dow <= 5, start: '09:00', end: '17:00' };
    }),
  );

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const tzOptions = [...new Set([detectedTz, timezone, ...TIMEZONES])];

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const rules: AvailabilityRule[] = [];
      daySchedule.forEach((d, dow) => {
        if (d.enabled) {
          rules.push({ dayOfWeek: dow, startMin: timeToMin(d.start), endMin: timeToMin(d.end) });
        }
      });
      const payload = {
        mailboxId,
        title,
        slug,
        description,
        durationMin: Number(durationMin),
        timezone,
        location,
        minNoticeMin: Number(minNoticeMin),
        bufferAfterMin: Number(bufferAfterMin),
        maxDaysAhead: Number(maxDaysAhead),
        rules,
      };
      if (initial) {
        await patch(`/scheduling/types/${initial.id}`, payload);
      } else {
        await post('/scheduling/types', payload);
      }
      onSaved();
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
      title={initial ? `Edit "${initial.title}"` : 'New booking type'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="booking-type-form" loading={busy}>
            {initial ? 'Save changes' : 'Create booking link'}
          </Button>
        </>
      }
    >
      <form id="booking-type-form" onSubmit={submit} className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="grid gap-3.5 sm:grid-cols-2">
          <Field label="Title">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} required />
          </Field>
          <Field label="Public URL slug" hint={`Public link: /book/${slug || 'your-slug'}`}>
            <Input value={slug} onChange={(e) => setSlug(e.target.value)} className="font-mono text-[13px]" required />
          </Field>
          <Field label="Organizer mailbox" hint=".ics invites are sent from this address.">
            <Select value={mailboxId} onChange={(e) => setMailboxId(Number(e.target.value))}>
              {mailboxes.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.address}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Duration">
            <Select value={durationMin} onChange={(e) => setDurationMin(e.target.value)}>
              {[15, 30, 45, 60, 90, 120].map((m) => (
                <option key={m} value={m}>
                  {m} minutes
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Host timezone">
            <Select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
              {tzOptions.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Location / meeting link">
            <Input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="https://meet.google.com/... or Phone" />
          </Field>
          <Field label="Min notice (minutes)">
            <Input type="number" min={0} value={minNoticeMin} onChange={(e) => setMinNoticeMin(e.target.value)} />
          </Field>
          <Field label="Buffer after (minutes)">
            <Input type="number" min={0} max={240} value={bufferAfterMin} onChange={(e) => setBufferAfterMin(e.target.value)} />
          </Field>
          <Field label="Booking horizon (days ahead)">
            <Input type="number" min={1} max={365} value={maxDaysAhead} onChange={(e) => setMaxDaysAhead(e.target.value)} />
          </Field>
          <Field label="Description" className="sm:col-span-2">
            <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Quick intro chat to discuss your project." />
          </Field>
        </div>

        <div className="space-y-2 rounded-xl border border-border p-3.5">
          <div className="text-xs font-semibold text-fg">Weekly availability hours ({timezone})</div>
          <div className="space-y-2">
            {DAYS.map((day, dow) => {
              const row = daySchedule[dow];
              return (
                <div key={day} className="flex flex-wrap items-center gap-3 text-xs">
                  <div className="flex w-20 items-center gap-2">
                    <Switch
                      checked={row.enabled}
                      onChange={(enabled) => setDaySchedule((prev) => prev.map((item, i) => (i === dow ? { ...item, enabled } : item)))}
                      label={day}
                    />
                    <span className={row.enabled ? 'font-medium text-fg' : 'text-faint'}>{day}</span>
                  </div>
                  {row.enabled ? (
                    <div className="flex items-center gap-2">
                      <Input
                        type="time"
                        value={row.start}
                        onChange={(e) => setDaySchedule((prev) => prev.map((item, i) => (i === dow ? { ...item, start: e.target.value } : item)))}
                        className="h-8 w-28 text-xs"
                      />
                      <span className="text-muted">to</span>
                      <Input
                        type="time"
                        value={row.end}
                        onChange={(e) => setDaySchedule((prev) => prev.map((item, i) => (i === dow ? { ...item, end: e.target.value } : item)))}
                        className="h-8 w-28 text-xs"
                      />
                    </div>
                  ) : (
                    <span className="text-faint">Unavailable</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </form>
    </Dialog>
  );
}
