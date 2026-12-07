import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { Calendar, CheckCircle2, ChevronLeft, ChevronRight, Clock, Download, Globe, MapPin, User, XCircle } from 'lucide-react';
import { errorText, get, post } from '../../lib/api';
import { Button } from '../../components/ui/button';
import { Field, Input, Select, Textarea } from '../../components/ui/form';
import { Alert, Badge, Card, PageSpinner } from '../../components/ui/misc';
import { LogoMark } from '../../components/Logo';

interface PublicBookingTypeInfo {
  id: number;
  slug: string;
  title: string;
  description: string;
  durationMin: number;
  maxDaysAhead: number;
  minNoticeMin: number;
  timezone: string;
  location: string;
  hostName: string;
  hostEmail: string;
  enabledDays: number[];
  instanceName: string;
}

interface AvailableSlot {
  startAt: number;
  endAt: number;
  startIso: string;
  endIso: string;
  date: string;
}

interface BookingConfirmation {
  id: number;
  uid: string;
  cancelToken: string;
  title: string;
  hostName: string;
  hostEmail: string;
  guestName: string;
  guestEmail: string;
  guestTimezone: string;
  location: string;
  notes: string;
  startAt: number;
  endAt: number;
  startIso: string;
  endIso: string;
  status: 'confirmed' | 'cancelled';
  icsSent: boolean;
  icsDownloadUrl: string;
}

const COMMON_TIMEZONES = [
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

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function monthRange(year: number, monthIndex: number): { from: string; to: string; daysInMonth: number; firstDow: number } {
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const firstDow = new Date(Date.UTC(year, monthIndex, 1)).getUTCDay();
  const ym = `${year}-${pad2(monthIndex + 1)}`;
  return { from: `${ym}-01`, to: `${ym}-${pad2(daysInMonth)}`, daysInMonth, firstDow };
}

function formatSlotTime(epochMs: number, tz: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(epochMs));
}

function formatFullSlot(startAt: number, endAt: number, tz: string): string {
  const datePart = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(startAt));
  const timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  return `${datePart} · ${timeFmt.format(new Date(startAt))} – ${timeFmt.format(new Date(endAt))}`;
}

export default function PublicBookPage() {
  const { slug = '' } = useParams();
  const [searchParams] = useSearchParams();
  const cancelParam = searchParams.get('cancel');

  const detectedTz = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  }, []);

  const [info, setInfo] = useState<PublicBookingTypeInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const now = new Date();
  const [viewYear, setViewYear] = useState(now.getUTCFullYear());
  const [viewMonth, setViewMonth] = useState(now.getUTCMonth());
  const [slots, setSlots] = useState<AvailableSlot[]>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);

  const [guestTz, setGuestTz] = useState(detectedTz);
  const [selectedDate, setSelectedDate] = useState<string>('');
  const [selectedSlot, setSelectedSlot] = useState<AvailableSlot | null>(null);

  const [guestName, setGuestName] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [confirmed, setConfirmed] = useState<BookingConfirmation | null>(null);

  const [cancelling, setCancelling] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelError, setCancelError] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError('');
    get<PublicBookingTypeInfo>(`/public/book/${encodeURIComponent(slug)}`)
      .then((data) => {
        if (!alive) return;
        setInfo(data);
        setLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setLoadError(errorText(e));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [slug]);

  const { from, to, daysInMonth, firstDow } = useMemo(() => monthRange(viewYear, viewMonth), [viewYear, viewMonth]);

  useEffect(() => {
    if (!info || cancelParam) return;
    let alive = true;
    setSlotsLoading(true);
    get<{ slots: AvailableSlot[] }>(`/public/book/${encodeURIComponent(slug)}/slots?from=${from}&to=${to}`)
      .then((data) => {
        if (!alive) return;
        setSlots(data.slots);
        setSlotsLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        setSlots([]);
        setSlotsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [info, slug, from, to, cancelParam]);

  // Group slots by YYYY-MM-DD in the guest's selected timezone.
  const slotsByDate = useMemo(() => {
    const map = new Map<string, AvailableSlot[]>();
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: guestTz, year: 'numeric', month: '2-digit', day: '2-digit' });
    for (const s of slots) {
      const key = fmt.format(new Date(s.startAt));
      const list = map.get(key) ?? [];
      list.push(s);
      map.set(key, list);
    }
    return map;
  }, [slots, guestTz]);

  useEffect(() => {
    if (!selectedDate || !slotsByDate.has(selectedDate)) {
      const firstAvailable = [...slotsByDate.keys()].sort()[0] ?? '';
      setSelectedDate(firstAvailable);
      setSelectedSlot(null);
    }
  }, [slotsByDate, selectedDate]);

  const timezoneOptions = useMemo(() => {
    const set = new Set([detectedTz, info?.timezone ?? 'UTC', ...COMMON_TIMEZONES]);
    return [...set];
  }, [detectedTz, info?.timezone]);

  const handleBook = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedSlot) return;
    setSubmitting(true);
    setSubmitError('');
    try {
      const res = await post<BookingConfirmation>(`/public/book/${encodeURIComponent(slug)}`, {
        startIso: selectedSlot.startIso,
        guestName,
        guestEmail,
        guestTimezone: guestTz,
        notes,
      });
      setConfirmed(res);
    } catch (err) {
      setSubmitError(errorText(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async (token: string) => {
    setCancelling(true);
    setCancelError('');
    try {
      await post(`/public/book/cancel/${encodeURIComponent(token)}`, { reason: cancelReason });
      setCancelled(true);
    } catch (err) {
      setCancelError(errorText(err));
    } finally {
      setCancelling(false);
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg">
        <PageSpinner />
      </div>
    );
  }

  if (loadError || !info) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-bg p-6">
        <Card className="w-full max-w-md p-6 text-center">
          <div className="mx-auto mb-3 grid h-11 w-11 place-items-center rounded-xl bg-danger-soft text-danger">
            <XCircle className="h-5 w-5" />
          </div>
          <h1 className="text-base font-semibold">Booking link unavailable</h1>
          <p className="mt-1 text-sm text-muted">{loadError || 'This scheduling page does not exist or is paused.'}</p>
        </Card>
      </div>
    );
  }

  const monthLabel = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(Date.UTC(viewYear, viewMonth, 1)),
  );
  const daySlots = selectedDate ? (slotsByDate.get(selectedDate) ?? []) : [];

  return (
    <div className="min-h-screen bg-bg px-4 py-8 sm:py-12">
      <div className="mx-auto max-w-4xl">
        <div className="mb-5 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <LogoMark size={22} />
            <span>{info.instanceName}</span>
          </div>
          <Badge tone="neutral">Scheduling</Badge>
        </div>

        {cancelParam ? (
          <Card className="mx-auto max-w-lg p-6">
            {cancelled ? (
              <div className="space-y-3 text-center">
                <div className="mx-auto grid h-11 w-11 place-items-center rounded-xl bg-success-soft text-success">
                  <CheckCircle2 className="h-5 w-5" />
                </div>
                <h1 className="text-lg font-semibold">Booking cancelled</h1>
                <p className="text-sm text-muted">
                  Your booking for <strong>{info.title}</strong> with {info.hostName} has been cancelled and a cancellation `.ics` update was sent.
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                <h1 className="text-lg font-semibold">Cancel your booking?</h1>
                <p className="text-sm text-muted">
                  This will cancel your scheduled <strong>{info.title}</strong> with {info.hostName} and notify both parties with an updated calendar invite.
                </p>
                {cancelError && <Alert tone="danger">{cancelError}</Alert>}
                <Field label="Reason (optional)">
                  <Textarea rows={3} value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} placeholder="Need to reschedule for next week..." />
                </Field>
                <div className="flex justify-end gap-2">
                  <Button variant="danger" loading={cancelling} onClick={() => handleCancel(cancelParam)}>
                    Confirm cancellation
                  </Button>
                </div>
              </div>
            )}
          </Card>
        ) : confirmed ? (
          <Card className="mx-auto max-w-xl p-7">
            <div className="flex items-start gap-3.5">
              <div className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-success-soft text-success">
                <CheckCircle2 className="h-6 w-6" />
              </div>
              <div className="min-w-0 flex-1">
                <h1 className="text-lg font-semibold">You&apos;re booked!</h1>
                <p className="mt-1 text-sm text-muted">
                  {confirmed.icsSent
                    ? `A calendar invite (.ics) confirmation has been emailed to ${confirmed.guestEmail}.`
                    : 'Your booking is confirmed. Download the .ics calendar invite below to add it to your calendar.'}
                </p>
              </div>
            </div>

            <div className="mt-5 space-y-2.5 rounded-xl border border-border bg-surface-2/60 p-4 text-sm">
              <div className="font-semibold text-fg">{confirmed.title}</div>
              <div className="flex items-center gap-2 text-muted">
                <User className="h-4 w-4 shrink-0 text-faint" />
                <span>
                  {confirmed.hostName} ({confirmed.hostEmail}) &amp; {confirmed.guestName}
                </span>
              </div>
              <div className="flex items-center gap-2 text-muted">
                <Calendar className="h-4 w-4 shrink-0 text-faint" />
                <span>{formatFullSlot(confirmed.startAt, confirmed.endAt, confirmed.guestTimezone)}</span>
              </div>
              {confirmed.location && (
                <div className="flex items-center gap-2 text-muted">
                  <MapPin className="h-4 w-4 shrink-0 text-faint" />
                  <span>{confirmed.location}</span>
                </div>
              )}
            </div>

            {cancelled ? (
              <div className="mt-5">
                <Alert tone="warning">This booking has been cancelled.</Alert>
              </div>
            ) : (
              <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
                <a
                  href={confirmed.icsDownloadUrl}
                  download="invite.ics"
                  className="inline-flex h-9 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-white shadow-card transition-opacity hover:opacity-90"
                >
                  <Download className="h-4 w-4" />
                  Download .ics invite
                </a>
                <Button variant="ghost" size="sm" loading={cancelling} onClick={() => handleCancel(confirmed.cancelToken)}>
                  Cancel booking
                </Button>
              </div>
            )}
          </Card>
        ) : (
          <Card className="overflow-hidden">
            <div className="grid md:grid-cols-[300px_1fr]">
              {/* Left column: Event details */}
              <div className="border-b border-border bg-surface-2/40 p-6 md:border-r md:border-b-0">
                <div className="text-xs font-medium tracking-wide text-muted uppercase">{info.hostName}</div>
                <h1 className="mt-1 text-xl font-semibold tracking-tight">{info.title}</h1>
                {info.description && <p className="mt-2.5 text-sm leading-relaxed text-muted whitespace-pre-wrap">{info.description}</p>}

                <div className="mt-5 space-y-2.5 text-[13px] text-muted">
                  <div className="flex items-center gap-2">
                    <Clock className="h-4 w-4 shrink-0 text-faint" />
                    <span>{info.durationMin} minutes</span>
                  </div>
                  {info.location && (
                    <div className="flex items-center gap-2">
                      <MapPin className="h-4 w-4 shrink-0 text-faint" />
                      <span className="break-all">{info.location}</span>
                    </div>
                  )}
                  <div className="flex items-center gap-2">
                    <Globe className="h-4 w-4 shrink-0 text-faint" />
                    <Select value={guestTz} onChange={(e) => setGuestTz(e.target.value)} className="h-8 text-xs">
                      {timezoneOptions.map((tz) => (
                        <option key={tz} value={tz}>
                          {tz}
                        </option>
                      ))}
                    </Select>
                  </div>
                </div>
              </div>

              {/* Right column: Date & time selection OR booking form */}
              <div className="p-6">
                {selectedSlot ? (
                  <form onSubmit={handleBook} className="space-y-4">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h2 className="text-base font-semibold">Enter your details</h2>
                        <p className="text-xs text-muted">{formatFullSlot(selectedSlot.startAt, selectedSlot.endAt, guestTz)}</p>
                      </div>
                      <Button type="button" size="xs" onClick={() => setSelectedSlot(null)}>
                        Change time
                      </Button>
                    </div>
                    {submitError && <Alert tone="danger">{submitError}</Alert>}
                    <Field label="Your name">
                      <Input value={guestName} onChange={(e) => setGuestName(e.target.value)} placeholder="Jane Doe" required />
                    </Field>
                    <Field label="Email address" hint="We'll send your .ics calendar confirmation here.">
                      <Input type="email" value={guestEmail} onChange={(e) => setGuestEmail(e.target.value)} placeholder="jane@company.com" required />
                    </Field>
                    <Field label="Notes (optional)">
                      <Textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Anything that helps prepare for our call..." />
                    </Field>
                    <div className="flex justify-end gap-2 pt-2">
                      <Button type="button" onClick={() => setSelectedSlot(null)}>
                        Back
                      </Button>
                      <Button type="submit" variant="primary" loading={submitting}>
                        Confirm booking
                      </Button>
                    </div>
                  </form>
                ) : (
                  <div className="grid gap-6 lg:grid-cols-[1fr_210px]">
                    {/* Month calendar */}
                    <div>
                      <div className="mb-3 flex items-center justify-between">
                        <h2 className="text-sm font-semibold">{monthLabel}</h2>
                        <div className="flex items-center gap-1">
                          <Button
                            size="xs"
                            icon={<ChevronLeft className="h-3.5 w-3.5" />}
                            onClick={() => {
                              if (viewMonth === 0) {
                                setViewYear((y) => y - 1);
                                setViewMonth(11);
                              } else {
                                setViewMonth((m) => m - 1);
                              }
                            }}
                            aria-label="Previous month"
                          />
                          <Button
                            size="xs"
                            icon={<ChevronRight className="h-3.5 w-3.5" />}
                            onClick={() => {
                              if (viewMonth === 11) {
                                setViewYear((y) => y + 1);
                                setViewMonth(0);
                              } else {
                                setViewMonth((m) => m + 1);
                              }
                            }}
                            aria-label="Next month"
                          />
                        </div>
                      </div>
                      <div className="grid grid-cols-7 gap-1 text-center text-[11px] font-medium text-faint">
                        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => (
                          <div key={d} className="py-1">
                            {d}
                          </div>
                        ))}
                      </div>
                      <div className="mt-1 grid grid-cols-7 gap-1">
                        {Array.from({ length: firstDow }).map((_, i) => (
                          <div key={`pad-${i}`} />
                        ))}
                        {Array.from({ length: daysInMonth }).map((_, idx) => {
                          const day = idx + 1;
                          const dateStr = `${viewYear}-${pad2(viewMonth + 1)}-${pad2(day)}`;
                          const hasSlots = (slotsByDate.get(dateStr)?.length ?? 0) > 0;
                          const isSelected = selectedDate === dateStr;
                          return (
                            <button
                              key={dateStr}
                              type="button"
                              disabled={!hasSlots}
                              onClick={() => setSelectedDate(dateStr)}
                              className={`h-9 rounded-lg text-[13px] font-medium transition-colors ${
                                isSelected
                                  ? 'bg-primary text-white'
                                  : hasSlots
                                    ? 'bg-primary-soft/70 text-primary-text hover:bg-primary-soft'
                                    : 'cursor-not-allowed text-faint/50'
                              }`}
                            >
                              {day}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Time slots for selected day */}
                    <div className="border-t border-border pt-4 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-5">
                      <div className="mb-2.5 text-xs font-semibold text-muted">{selectedDate || 'Select a date'}</div>
                      {slotsLoading ? (
                        <div className="py-8 text-center text-xs text-muted">Loading slots…</div>
                      ) : daySlots.length === 0 ? (
                        <div className="py-8 text-center text-xs text-muted">No open times this month. Try the next month.</div>
                      ) : (
                        <div className="flex max-h-72 flex-col gap-1.5 overflow-y-auto pr-1">
                          {daySlots.map((slot) => (
                            <button
                              key={slot.startIso}
                              type="button"
                              onClick={() => setSelectedSlot(slot)}
                              className="rounded-lg border border-border bg-surface px-3 py-2 text-center text-[13px] font-medium text-fg transition-colors hover:border-primary hover:bg-primary-soft hover:text-primary-text"
                            >
                              {formatSlotTime(slot.startAt, guestTz)}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}
