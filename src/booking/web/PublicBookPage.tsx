import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useParams } from 'react-router';
import { Calendar, CheckCircle2, ChevronLeft, ChevronRight, Clock, Download, Globe, MapPin, Phone, User, UserPlus, Video, X, XCircle } from 'lucide-react';
import { errorText, get, post } from '../../web/lib/api';
import { Button } from '../../web/components/ui/button';
import { Field, Input, Select, Textarea } from '../../web/components/ui/form';
import { Alert, Badge, Card, PageSpinner } from '../../web/components/ui/misc';
import { LogoMark } from '../../web/components/Logo';
import {
  BOOKING_LOCATION_LABELS,
  COMMON_TIMEZONES,
  type AvailableSlot,
  type BookingConfirmation,
  type BookingLocationType,
  type PublicBookingEventInfo,
} from '../shared/types';
import { parseNamedRecipientString, type NamedRecipientInput } from '../shared/recipients';
import { sanitizeBookingDescriptionClient } from './descriptionHtml';
import { useBookingTrackingScripts } from './useTrackingScripts';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function shiftDateYmd(year: number, monthIndex: number, day: number): string {
  const dt = new Date(Date.UTC(year, monthIndex, day));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function monthRange(year: number, monthIndex: number) {
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const firstDow = new Date(Date.UTC(year, monthIndex, 1)).getUTCDay();
  const ym = `${year}-${pad2(monthIndex + 1)}`;
  // Pad by 1 day on each edge so visitors in any timezone relative to the host see all boundary slots.
  const fetchFrom = shiftDateYmd(year, monthIndex, 0);
  const fetchTo = shiftDateYmd(year, monthIndex, daysInMonth + 1);
  return { ym, from: `${ym}-01`, to: `${ym}-${pad2(daysInMonth)}`, fetchFrom, fetchTo, daysInMonth, firstDow };
}

function formatDateKeyInTz(epochMs: number, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(epochMs));
  let year = '';
  let month = '';
  let day = '';
  for (const p of parts) {
    if (p.type === 'year') year = p.value;
    else if (p.type === 'month') month = p.value;
    else if (p.type === 'day') day = p.value;
  }
  return `${year}-${month}-${day}`;
}

function formatSlotTime(epochMs: number, tz: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(epochMs));
}

function formatFullSlot(startUtc: number, endUtc: number, tz: string): string {
  const datePart = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(startUtc));
  const timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  return `${datePart} · ${timeFmt.format(new Date(startUtc))} – ${timeFmt.format(new Date(endUtc))}`;
}

function LocationIcon({ type }: { type: BookingLocationType }) {
  if (type === 'phone') return <Phone className="h-4 w-4 shrink-0 text-faint" />;
  if (type === 'in_person') return <MapPin className="h-4 w-4 shrink-0 text-faint" />;
  return <Video className="h-4 w-4 shrink-0 text-faint" />;
}

export default function PublicBookPage({ portalDomain }: { portalDomain?: string } = {}) {
  const { username = '', slug = '' } = useParams();

  const detectedTz = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  }, []);

  const [info, setInfo] = useState<PublicBookingEventInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const now = new Date();
  const [viewYear, setViewYear] = useState(now.getFullYear());
  const [viewMonth, setViewMonth] = useState(now.getMonth());
  const [slots, setSlots] = useState<AvailableSlot[]>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);

  const [guestTz, setGuestTz] = useState(detectedTz);
  const [selectedDate, setSelectedDate] = useState('');
  const [selectedSlot, setSelectedSlot] = useState<AvailableSlot | null>(null);

  const [guestName, setGuestName] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [showAdditionalGuests, setShowAdditionalGuests] = useState(false);
  const [additionalGuests, setAdditionalGuests] = useState<NamedRecipientInput[]>([]);
  const [guestNameDraft, setGuestNameDraft] = useState('');
  const [guestDraft, setGuestDraft] = useState('');
  const [guestNotes, setGuestNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [confirmed, setConfirmed] = useState<BookingConfirmation | null>(null);

  useBookingTrackingScripts(info?.trackingScript);

  const apiBasePath = useMemo(() => {
    if (portalDomain && !username) {
      return `/public/book/domain/${encodeURIComponent(portalDomain)}/${encodeURIComponent(slug)}`;
    }
    return `/public/book/${encodeURIComponent(username)}/${encodeURIComponent(slug)}`;
  }, [portalDomain, username, slug]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError('');
    get<PublicBookingEventInfo>(apiBasePath)
      .then((data) => {
        if (!alive) return;
        setInfo(data);
        document.title = `${data.title} · ${data.brandName || data.instanceName}`;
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
  }, [apiBasePath]);

  const { ym, fetchFrom, fetchTo, daysInMonth, firstDow } = useMemo(() => monthRange(viewYear, viewMonth), [viewYear, viewMonth]);

  useEffect(() => {
    if (!info) return;
    let alive = true;
    setSlotsLoading(true);
    get<{ slots: AvailableSlot[] }>(`${apiBasePath}/slots?from=${fetchFrom}&to=${fetchTo}`)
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
  }, [info, apiBasePath, fetchFrom, fetchTo]);

  const slotsByDate = useMemo(() => {
    const map = new Map<string, AvailableSlot[]>();
    const monthPrefix = `${ym}-`;
    for (const s of slots) {
      const key = formatDateKeyInTz(s.startTimeUtc, guestTz);
      if (!key.startsWith(monthPrefix)) continue;
      const list = map.get(key) ?? [];
      list.push(s);
      map.set(key, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.startTimeUtc - b.startTimeUtc);
    }
    return map;
  }, [slots, guestTz, ym]);

  useEffect(() => {
    if (!selectedDate || !slotsByDate.has(selectedDate)) {
      const firstDate = [...slotsByDate.keys()].sort()[0] ?? '';
      setSelectedDate(firstDate);
      setSelectedSlot(null);
    }
  }, [slotsByDate, selectedDate]);

  const timezoneOptions = useMemo(() => [...new Set([detectedTz, info?.hostTimezone ?? 'UTC', ...COMMON_TIMEZONES])], [detectedTz, info?.hostTimezone]);

  const commitGuestDraft = (raw: string, rawName = guestNameDraft) => {
    const parsed = parseNamedRecipientString(raw);
    if (!parsed.length) return;
    const cleanName = rawName.trim();
    setAdditionalGuests((prev) => {
      const next = [...prev];
      for (const item of parsed) {
        const effectiveName = item.name || (parsed.length === 1 ? cleanName : '');
        const idx = next.findIndex((g) => g.email === item.email);
        if (idx >= 0) {
          if (!next[idx].name && effectiveName) next[idx] = { ...next[idx], name: effectiveName };
        } else if (next.length < 10) {
          next.push(effectiveName ? { email: item.email, name: effectiveName } : { email: item.email });
        }
      }
      return next;
    });
    setGuestDraft('');
    setGuestNameDraft('');
  };

  const onGuestDraftKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
      e.preventDefault();
      commitGuestDraft(guestDraft);
    } else if (e.key === 'Backspace' && !guestDraft && !guestNameDraft && additionalGuests.length > 0) {
      setAdditionalGuests((prev) => prev.slice(0, -1));
    }
  };

  const handleBook = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedSlot) return;
    setSubmitting(true);
    setSubmitError('');
    const mergedGuests = [...additionalGuests];
    if (guestDraft.trim()) {
      const parsed = parseNamedRecipientString(guestDraft.trim());
      for (const item of parsed) {
        const effectiveName = item.name || (parsed.length === 1 ? guestNameDraft.trim() : '');
        if (!mergedGuests.some((g) => g.email === item.email) && mergedGuests.length < 10) {
          mergedGuests.push(effectiveName ? { email: item.email, name: effectiveName } : { email: item.email });
        }
      }
    }
    try {
      const res = await post<BookingConfirmation>(apiBasePath, {
        startIso: selectedSlot.startIso,
        guestName,
        guestEmail,
        guestTimezone: guestTz,
        guestNotes,
        ...(mergedGuests.length ? { additionalGuests: mergedGuests } : {}),
      });
      setConfirmed(res);
    } catch (err) {
      setSubmitError(errorText(err));
    } finally {
      setSubmitting(false);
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
      <div className="flex min-h-screen items-center justify-center bg-bg p-6">
        <Card className="w-full max-w-md p-6 text-center">
          <div className="mx-auto mb-3 grid h-11 w-11 place-items-center rounded-xl bg-danger-soft text-danger">
            <XCircle className="h-5 w-5" />
          </div>
          <h1 className="text-base font-semibold">Booking page unavailable</h1>
          <p className="mt-1 text-sm text-muted">{loadError || 'This booking link does not exist or is paused.'}</p>
        </Card>
      </div>
    );
  }

  const monthLabel = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(Date.UTC(viewYear, viewMonth, 1)),
  );
  const daySlots = selectedDate ? (slotsByDate.get(selectedDate) ?? []) : [];
  const locationDisplay = info.locationValue || BOOKING_LOCATION_LABELS[info.locationType];

  const displayBrand = info.brandName || info.instanceName;

  return (
    <div className="min-h-screen bg-bg px-4 py-8 sm:py-12">
      <div className="mx-auto max-w-4xl">
        <div className="mb-5 flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5 text-sm font-semibold">
            {info.brandLogoUrl ? (
              <img src={info.brandLogoUrl} alt={displayBrand} className="h-8 max-w-[180px] w-auto shrink-0 rounded object-contain" />
            ) : (
              <LogoMark size={22} name={displayBrand} />
            )}
            <span className="truncate">{displayBrand}</span>
          </div>
          <Badge tone="neutral">Calendar &amp; Booking</Badge>
        </div>

        {confirmed ? (
          <Card className="mx-auto max-w-xl p-7">
            <div className="flex items-start gap-3.5">
              <div className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-success-soft text-success">
                <CheckCircle2 className="h-6 w-6" />
              </div>
              <div className="min-w-0 flex-1">
                <h1 className="text-lg font-semibold">Booking Confirmed</h1>
                <p className="mt-1 text-sm text-muted">
                  {confirmed.emailSent
                    ? `A calendar invite (.ics) has been emailed to ${confirmed.guestEmail} and ${confirmed.hostName}.`
                    : 'Your booking is confirmed. Download the .ics calendar invite below to add it to your calendar.'}
                </p>
              </div>
            </div>

            <div className="mt-5 space-y-2.5 rounded-xl border border-border bg-surface-2/60 p-4 text-sm">
              <div className="font-semibold text-fg">{confirmed.eventTypeTitle}</div>
              <div className="flex items-center gap-2 text-muted">
                <User className="h-4 w-4 shrink-0 text-faint" />
                <span>
                  {confirmed.hostName} &amp; {confirmed.guestName}
                  {confirmed.additionalGuests?.length ? ` (+${confirmed.additionalGuests.length} guest${confirmed.additionalGuests.length === 1 ? '' : 's'})` : ''}
                </span>
              </div>
              <div className="flex items-center gap-2 text-muted">
                <Calendar className="h-4 w-4 shrink-0 text-faint" />
                <span>{formatFullSlot(confirmed.startTimeUtc, confirmed.endTimeUtc, confirmed.guestTimezone)}</span>
              </div>
              <div className="flex items-center gap-2 text-muted">
                <LocationIcon type={confirmed.locationType} />
                <span className="break-all">{confirmed.locationValue || BOOKING_LOCATION_LABELS[confirmed.locationType]}</span>
              </div>
            </div>

            {confirmed.signatureRequest && (
              <div className="mt-4 rounded-xl border border-primary/30 bg-primary-soft/60 p-4">
                <div className="text-xs font-semibold tracking-wide text-primary-text uppercase">Document to Review &amp; Sign</div>
                <p className="mt-1 text-sm text-fg">
                  Please review and sign <strong>{confirmed.signatureRequest.templateTitle}</strong> ahead of our meeting.
                </p>
                <div className="mt-3">
                  <Link
                    to={confirmed.signatureRequest.signingPath}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-xs font-medium text-white shadow-card hover:opacity-90"
                  >
                    Review &amp; Sign Document
                  </Link>
                </div>
              </div>
            )}

            <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
              <a
                href={confirmed.icsDownloadUrl}
                download="invite.ics"
                className="inline-flex h-9 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-white shadow-card hover:opacity-90"
              >
                <Download className="h-4 w-4" />
                Download .ics invite
              </a>
              <Link to={`/book/cancel/${confirmed.cancelToken}`} className="text-xs font-medium text-muted hover:text-danger hover:underline">
                Need to cancel?
              </Link>
            </div>
          </Card>
        ) : (
          <Card className="overflow-hidden">
            <div className="grid md:grid-cols-[300px_1fr]">
              <div className="border-b border-border bg-surface-2/40 p-6 md:border-r md:border-b-0">
                <div className="text-xs font-medium tracking-wide text-muted uppercase">{info.hostName}</div>
                <h1 className="mt-1 text-xl font-semibold tracking-tight">{info.title}</h1>
                {(() => {
                  const safeDesc = sanitizeBookingDescriptionClient(info.description);
                  if (!safeDesc) return null;
                  return (
                    <div
                      className="booking-rich-text mt-2.5 text-sm leading-relaxed text-muted"
                      // Safe: sanitized both server-side via HTMLRewriter and client-side via DOMPurify allowlist.
                      dangerouslySetInnerHTML={{ __html: safeDesc }}
                    />
                  );
                })()}

                <div className="mt-5 space-y-2.5 text-[13px] text-muted">
                  <div className="flex items-center gap-2">
                    <Clock className="h-4 w-4 shrink-0 text-faint" />
                    <span>{info.durationMinutes} minutes</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <LocationIcon type={info.locationType} />
                    <span className="break-all">{locationDisplay}</span>
                  </div>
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

              <div className="p-6">
                {selectedSlot ? (
                  <form onSubmit={handleBook} className="space-y-4">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h2 className="text-base font-semibold">Enter your details</h2>
                        <p className="text-xs text-muted">{formatFullSlot(selectedSlot.startTimeUtc, selectedSlot.endTimeUtc, guestTz)}</p>
                      </div>
                      <Button type="button" size="xs" onClick={() => setSelectedSlot(null)}>
                        Change time
                      </Button>
                    </div>
                    {submitError && <Alert tone="danger">{submitError}</Alert>}
                    <Field label="Your name">
                      <Input value={guestName} onChange={(e) => setGuestName(e.target.value)} placeholder="Jane Doe" required />
                    </Field>
                    <Field label="Email address" hint="We'll email your .ics calendar invite and cancellation link here.">
                      <Input type="email" value={guestEmail} onChange={(e) => setGuestEmail(e.target.value)} placeholder="jane@company.com" required />
                    </Field>
                    {!showAdditionalGuests ? (
                      <div>
                        <button
                          type="button"
                          onClick={() => setShowAdditionalGuests(true)}
                          className="inline-flex items-center gap-1.5 text-xs font-medium text-primary-text hover:underline"
                        >
                          <UserPlus className="h-3.5 w-3.5" />
                          + Add Guests
                        </button>
                      </div>
                    ) : (
                      <Field
                        label="Additional guests (optional)"
                        hint='Add teammates with optional names (or paste "Alex Smith <alex@company.com>"). Everyone receives a personalized .ics invite.'
                      >
                        <div className="space-y-2">
                          {additionalGuests.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {additionalGuests.map((g) => (
                                <Badge key={g.email} tone="neutral">
                                  <span className="inline-flex items-center gap-1">
                                    {g.name ? `${g.name} <${g.email}>` : g.email}
                                    <button
                                      type="button"
                                      aria-label={`Remove ${g.email}`}
                                      onClick={() => setAdditionalGuests((prev) => prev.filter((x) => x.email !== g.email))}
                                      className="rounded hover:opacity-75"
                                    >
                                      <X className="h-3 w-3" />
                                    </button>
                                  </span>
                                </Badge>
                              ))}
                            </div>
                          )}
                          <div className="grid gap-1.5 sm:grid-cols-[0.9fr_1.2fr_auto]">
                            <Input
                              value={guestNameDraft}
                              onChange={(e) => setGuestNameDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && guestDraft.trim()) {
                                  e.preventDefault();
                                  commitGuestDraft(guestDraft);
                                }
                              }}
                              placeholder="Guest name (optional)"
                              maxLength={120}
                            />
                            <Input
                              value={guestDraft}
                              onChange={(e) => setGuestDraft(e.target.value)}
                              onKeyDown={onGuestDraftKeyDown}
                              onBlur={() => commitGuestDraft(guestDraft)}
                              placeholder="teammate@company.com"
                            />
                            <Button
                              type="button"
                              size="sm"
                              disabled={!guestDraft.trim() || additionalGuests.length >= 10}
                              onClick={() => commitGuestDraft(guestDraft)}
                            >
                              Add
                            </Button>
                          </div>
                        </div>
                      </Field>
                    )}
                    <Field label="Notes (optional)">
                      <Textarea rows={3} value={guestNotes} onChange={(e) => setGuestNotes(e.target.value)} placeholder="Anything you'd like to share ahead of the meeting..." />
                    </Field>
                    <div className="flex justify-end gap-2 pt-2">
                      <Button type="button" onClick={() => setSelectedSlot(null)}>
                        Back
                      </Button>
                      <Button type="submit" variant="primary" loading={submitting}>
                        Confirm Booking
                      </Button>
                    </div>
                  </form>
                ) : (
                  <div className="grid gap-6 lg:grid-cols-[1fr_210px]">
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

                    <div className="border-t border-border pt-4 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-5">
                      <div className="mb-2.5 text-xs font-semibold text-muted">{selectedDate || 'Select a date'}</div>
                      {slotsLoading ? (
                        <div className="py-8 text-center text-xs text-muted">Loading available times…</div>
                      ) : daySlots.length === 0 ? (
                        <div className="py-8 text-center text-xs text-muted">No open slots in this month.</div>
                      ) : (
                        <div className="flex max-h-72 flex-col gap-1.5 overflow-y-auto pr-1">
                          {daySlots.map((slot) => (
                            <button
                              key={slot.startIso}
                              type="button"
                              onClick={() => setSelectedSlot(slot)}
                              className="rounded-lg border border-border bg-surface px-3 py-2 text-center text-[13px] font-medium text-fg transition-colors hover:border-primary hover:bg-primary-soft hover:text-primary-text"
                            >
                              {formatSlotTime(slot.startTimeUtc, guestTz)}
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
