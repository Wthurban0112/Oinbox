// Weekly Availability editor with searchable IANA timezone picker, 15-minute start/end time
// selectors (12h/24h toggle), split-shift intervals (+ Add interval), Copy to all weekdays,
// and Buffer Between Meetings selector.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Clock, Copy, Globe, Plus, Search, X } from 'lucide-react';
import { put } from '../../web/lib/api';
import { useAction } from '../../web/lib/hooks';
import { Button } from '../../web/components/ui/button';
import { Field, Select, Switch } from '../../web/components/ui/form';
import { Alert, Card, CardHeader } from '../../web/components/ui/misc';
import { useToast } from '../../web/components/ui/overlay';
import {
  BUFFER_MINUTE_OPTIONS,
  COMMON_TIMEZONES,
  type AvailabilityDay,
  type AvailabilityInterval,
  type UserAvailability,
} from '../shared/types';

const DAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

function hhMmToMinutes(val: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(val.trim());
  if (!m) return -1;
  return Number(m[1]) * 60 + Number(m[2]);
}

function minutesToHhMm(mins: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.round(mins)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function formatTimeOption(hhmm: string, use24h: boolean): string {
  const mins = hhMmToMinutes(hhmm);
  if (mins < 0) return hhmm;
  if (mins === 1440) return use24h ? '24:00' : '12:00 AM (next day)';
  const h24 = Math.floor(mins / 60);
  const m = mins % 60;
  if (use24h) return `${String(h24).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  const suffix = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${suffix}`;
}

const START_TIME_SLOTS: string[] = Array.from({ length: 96 }, (_, i) => minutesToHhMm(i * 15)); // 00:00..23:45
const END_TIME_SLOTS: string[] = Array.from({ length: 96 }, (_, i) => minutesToHhMm((i + 1) * 15)); // 00:15..24:00

function getAllIanaTimezones(extra: string[]): string[] {
  const set = new Set<string>(extra.filter(Boolean));
  for (const tz of COMMON_TIMEZONES) set.add(tz);
  try {
    const intlAny = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    if (typeof intlAny.supportedValuesOf === 'function') {
      for (const tz of intlAny.supportedValuesOf('timeZone')) set.add(tz);
    }
  } catch {
    // Fallback to COMMON_TIMEZONES in older runtimes.
  }
  return [...set];
}

function normalizeDayState(days: AvailabilityDay[]): Array<{
  dayOfWeek: number;
  isEnabled: boolean;
  intervals: AvailabilityInterval[];
}> {
  const byDay = new Map(days.map((d) => [d.dayOfWeek, d]));
  return [0, 1, 2, 3, 4, 5, 6].map((dow) => {
    const d = byDay.get(dow);
    if (!d) {
      return { dayOfWeek: dow, isEnabled: false, intervals: [{ startTime: '09:00', endTime: '17:00' }] };
    }
    const intervals =
      d.intervals && d.intervals.length > 0
        ? d.intervals.map((iv) => ({ startTime: iv.startTime, endTime: iv.endTime }))
        : [{ startTime: d.startTime || '09:00', endTime: d.endTime || '17:00' }];
    return {
      dayOfWeek: dow,
      isEnabled: Boolean(d.isEnabled),
      intervals,
    };
  });
}

function validateDayIntervals(dayLabel: string, isEnabled: boolean, intervals: AvailabilityInterval[]): string | null {
  if (!isEnabled) return null;
  if (!intervals.length) return `${dayLabel}: add at least one time window.`;
  const parsed = intervals.map((iv) => ({
    startMin: hhMmToMinutes(iv.startTime),
    endMin: hhMmToMinutes(iv.endTime),
  }));
  for (const p of parsed) {
    if (p.startMin < 0 || p.endMin < 0 || p.endMin <= p.startMin) {
      return `${dayLabel}: end time must be after start time.`;
    }
  }
  const sorted = [...parsed].sort((a, b) => a.startMin - b.startMin);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].startMin < sorted[i - 1].endMin) {
      return `${dayLabel}: time intervals cannot overlap.`;
    }
  }
  return null;
}

function suggestNextInterval(existing: AvailabilityInterval[]): AvailabilityInterval {
  if (!existing.length) return { startTime: '09:00', endTime: '17:00' };
  const lastEnd = Math.max(...existing.map((iv) => hhMmToMinutes(iv.endTime)));
  // Typical split-shift case: morning ends at 12:00 -> afternoon 13:00–17:00.
  if (lastEnd >= 660 && lastEnd <= 780) {
    const nextStart = Math.min(lastEnd + 60, 1380);
    const nextEnd = Math.min(Math.max(nextStart + 60, 1020), 1440);
    return { startTime: minutesToHhMm(nextStart), endTime: minutesToHhMm(nextEnd) };
  }
  if (lastEnd <= 1320) {
    const nextStart = Math.min(lastEnd + 60, 1380);
    const nextEnd = Math.min(nextStart + 120, 1440);
    return { startTime: minutesToHhMm(nextStart), endTime: minutesToHhMm(nextEnd) };
  }
  if (lastEnd <= 1410) {
    const nextStart = Math.min(lastEnd + 15, 1425);
    return { startTime: minutesToHhMm(nextStart), endTime: '24:00' };
  }
  return { startTime: '08:00', endTime: '09:00' };
}

function SearchableTimezonePicker({
  value,
  detectedTz,
  onChange,
}: {
  value: string;
  detectedTz: string;
  onChange: (tz: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);

  const allTimezones = useMemo(() => getAllIanaTimezones([detectedTz, value]), [detectedTz, value]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allTimezones.slice(0, 60);
    return allTimezones
      .filter((tz) => tz.toLowerCase().includes(q) || tz.replace(/_/g, ' ').toLowerCase().includes(q))
      .slice(0, 60);
  }, [allTimezones, query]);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => {
          setOpen((v) => !v);
          setQuery('');
        }}
        aria-expanded={open}
        aria-haspopup="listbox"
        className="flex h-9 w-full items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 text-left text-xs text-fg shadow-card transition-colors hover:border-border-strong"
      >
        <span className="flex min-w-0 items-center gap-2">
          <Globe className="h-3.5 w-3.5 shrink-0 text-faint" />
          <span className="truncate font-mono">{value}</span>
        </span>
        <Search className="h-3.5 w-3.5 shrink-0 text-faint" />
      </button>

      {open && (
        <div className="absolute left-0 right-0 z-30 mt-1.5 overflow-hidden rounded-xl border border-border bg-surface shadow-lg">
          <div className="border-b border-border p-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
              <input
                type="text"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search IANA timezone (e.g. America/New_York)..."
                className="h-8 w-full rounded-md border border-border bg-surface-2/60 pr-2.5 pl-8 text-xs text-fg outline-none focus:border-primary"
              />
            </div>
          </div>
          <div role="listbox" className="max-h-56 overflow-y-auto p-1">
            {filtered.length === 0 ? (
              <div className="px-3 py-4 text-center text-xs text-muted">No matching timezones found.</div>
            ) : (
              filtered.map((tz) => {
                const selected = tz === value;
                return (
                  <button
                    key={tz}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => {
                      onChange(tz);
                      setOpen(false);
                    }}
                    className={`flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left font-mono text-xs transition-colors ${
                      selected ? 'bg-primary-soft text-primary-text font-medium' : 'text-fg hover:bg-surface-2'
                    }`}
                  >
                    <span className="truncate">{tz}</span>
                    {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {detectedTz && detectedTz !== value && (
        <button
          type="button"
          onClick={() => onChange(detectedTz)}
          className="mt-1 text-[11px] font-medium text-primary-text hover:underline"
        >
          Use browser timezone ({detectedTz})
        </button>
      )}
    </div>
  );
}

export function AvailabilityEditor({ initial, onSaved }: { initial: UserAvailability; onSaved: () => void }) {
  const detectedTz = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  }, []);

  const resolvedInitialTz =
    !initial.isConfigured && initial.timezone === 'UTC' && detectedTz !== 'UTC'
      ? detectedTz
      : initial.timezone;

  const [timezone, setTimezone] = useState(resolvedInitialTz);
  const [bufferMinutes, setBufferMinutes] = useState<number>(initial.bufferMinutes ?? 0);
  const [days, setDays] = useState(() => normalizeDayState(initial.days));
  const [use24h, setUse24h] = useState(false);
  const [validationError, setValidationError] = useState('');

  const { run, busy } = useAction();
  const toast = useToast();

  useEffect(() => {
    setTimezone(
      !initial.isConfigured && initial.timezone === 'UTC' && detectedTz !== 'UTC'
        ? detectedTz
        : initial.timezone,
    );
    setBufferMinutes(initial.bufferMinutes ?? 0);
    setDays(normalizeDayState(initial.days));
    setValidationError('');
  }, [initial, detectedTz]);

  const dayErrors = useMemo(() => {
    const map = new Map<number, string>();
    for (const d of days) {
      const err = validateDayIntervals(DAY_LABELS[d.dayOfWeek], d.isEnabled, d.intervals);
      if (err) map.set(d.dayOfWeek, err);
    }
    return map;
  }, [days]);

  const updateInterval = (dow: number, idx: number, field: 'startTime' | 'endTime', value: string) => {
    setValidationError('');
    setDays((prev) =>
      prev.map((d) => {
        if (d.dayOfWeek !== dow) return d;
        const nextIntervals = d.intervals.map((iv, i) => (i === idx ? { ...iv, [field]: value } : iv));
        return { ...d, intervals: nextIntervals };
      }),
    );
  };

  const addInterval = (dow: number) => {
    setValidationError('');
    setDays((prev) =>
      prev.map((d) => {
        if (d.dayOfWeek !== dow || d.intervals.length >= 6) return d;
        return { ...d, intervals: [...d.intervals, suggestNextInterval(d.intervals)] };
      }),
    );
  };

  const removeInterval = (dow: number, idx: number) => {
    setValidationError('');
    setDays((prev) =>
      prev.map((d) => {
        if (d.dayOfWeek !== dow || d.intervals.length <= 1) return d;
        return { ...d, intervals: d.intervals.filter((_, i) => i !== idx) };
      }),
    );
  };

  const copyToAllWeekdays = (sourceDow: number) => {
    const source = days.find((d) => d.dayOfWeek === sourceDow);
    if (!source) return;
    setValidationError('');
    setDays((prev) =>
      prev.map((d) =>
        d.dayOfWeek >= 1 && d.dayOfWeek <= 5
          ? {
              ...d,
              isEnabled: source.isEnabled,
              intervals: source.intervals.map((iv) => ({ ...iv })),
            }
          : d,
      ),
    );
    toast.success(`Copied ${DAY_LABELS[sourceDow]} hours to Monday–Friday`);
  };

  const handleSave = () => {
    const firstErr = [...dayErrors.values()][0];
    if (firstErr) {
      setValidationError(firstErr);
      return;
    }
    setValidationError('');

    const payloadDays: AvailabilityDay[] = days.map((d) => {
      const sorted = [...d.intervals].sort((a, b) => hhMmToMinutes(a.startTime) - hhMmToMinutes(b.startTime));
      return {
        dayOfWeek: d.dayOfWeek,
        isEnabled: d.isEnabled,
        startTime: sorted[0]?.startTime || '09:00',
        endTime: sorted[sorted.length - 1]?.endTime || '17:00',
        intervals: sorted,
      };
    });

    void run(
      'save-avail',
      () =>
        put('/bookings/availability', {
          timezone,
          bufferMinutes,
          days: payloadDays,
        }).then(onSaved),
      'Availability hours saved',
    );
  };

  return (
    <Card>
      <CardHeader
        icon={<Globe />}
        title="Weekly Working Hours & Timezone"
        description="Set exact allowed start/end windows per day (including lunch breaks or split shifts) and meeting buffers. Public booking links automatically convert slots into each visitor's local browser timezone."
      />
      <div className="space-y-5 p-5">
        {validationError && <Alert tone="danger">{validationError}</Alert>}

        {timezone === 'UTC' && detectedTz && detectedTz !== 'UTC' && (
          <Alert tone="warning" title={`Availability timezone is set to UTC (your browser is in ${detectedTz})`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                Hours saved in UTC are shifted by your local offset on public booking links. Switch to{' '}
                <strong>{detectedTz}</strong> and save so your working hours match your local clock.
              </span>
              <Button type="button" size="xs" variant="primary" onClick={() => setTimezone(detectedTz)}>
                Switch to {detectedTz}
              </Button>
            </div>
          </Alert>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Your timezone" hint="Searchable IANA timezone used to interpret your weekly hours.">
            <SearchableTimezonePicker value={timezone} detectedTz={detectedTz} onChange={setTimezone} />
          </Field>

          <Field
            label="Buffer between meetings"
            hint="Automatically blocks breathing room before and after every confirmed booking."
          >
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {BUFFER_MINUTE_OPTIONS.map((mins) => {
                const active = bufferMinutes === mins;
                return (
                  <button
                    key={mins}
                    type="button"
                    onClick={() => setBufferMinutes(mins)}
                    className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors ${
                      active
                        ? 'border-primary bg-primary-soft text-primary-text'
                        : 'border-border bg-surface text-muted hover:border-border-strong hover:text-fg'
                    }`}
                  >
                    <Clock className="h-3.5 w-3.5" />
                    {mins === 0 ? '0 min (None)' : `${mins} min`}
                  </button>
                );
              })}
            </div>
          </Field>
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-fg">Weekly schedule</div>
            <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface-2/60 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setUse24h(false)}
                className={`rounded-md px-2 py-0.5 font-medium transition-colors ${!use24h ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg'}`}
              >
                12h (AM/PM)
              </button>
              <button
                type="button"
                onClick={() => setUse24h(true)}
                className={`rounded-md px-2 py-0.5 font-medium transition-colors ${use24h ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg'}`}
              >
                24h
              </button>
            </div>
          </div>

          <div className="divide-y divide-border rounded-xl border border-border">
            {days.map((d) => {
              const err = dayErrors.get(d.dayOfWeek);
              return (
                <div key={d.dayOfWeek} className="flex flex-col gap-2.5 px-4 py-3 text-sm sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex w-36 shrink-0 items-center gap-3 pt-1">
                    <Switch
                      checked={d.isEnabled}
                      onChange={(isEnabled) => {
                        setValidationError('');
                        setDays((prev) =>
                          prev.map((item) => (item.dayOfWeek === d.dayOfWeek ? { ...item, isEnabled } : item)),
                        );
                      }}
                      label={DAY_LABELS[d.dayOfWeek]}
                    />
                    <span className={d.isEnabled ? 'font-medium text-fg' : 'text-muted'}>{DAY_LABELS[d.dayOfWeek]}</span>
                  </div>

                  {d.isEnabled ? (
                    <div className="flex flex-1 flex-col gap-2">
                      {d.intervals.map((iv, idx) => {
                        const startChoices = START_TIME_SLOTS.includes(iv.startTime)
                          ? START_TIME_SLOTS
                          : [...START_TIME_SLOTS, iv.startTime].sort((a, b) => hhMmToMinutes(a) - hhMmToMinutes(b));
                        const endChoices = END_TIME_SLOTS.includes(iv.endTime)
                          ? END_TIME_SLOTS
                          : [...END_TIME_SLOTS, iv.endTime].sort((a, b) => hhMmToMinutes(a) - hhMmToMinutes(b));
                        return (
                          <div key={`${d.dayOfWeek}-${idx}`} className="flex flex-wrap items-center gap-2">
                            <Select
                              value={iv.startTime}
                              onChange={(e) => updateInterval(d.dayOfWeek, idx, 'startTime', e.target.value)}
                              aria-label={`${DAY_LABELS[d.dayOfWeek]} start time ${idx + 1}`}
                              className="h-8 w-36 text-xs"
                            >
                              {startChoices.map((t) => (
                                <option key={t} value={t}>
                                  {formatTimeOption(t, use24h)}
                                </option>
                              ))}
                            </Select>
                            <span className="text-xs text-muted">to</span>
                            <Select
                              value={iv.endTime}
                              onChange={(e) => updateInterval(d.dayOfWeek, idx, 'endTime', e.target.value)}
                              aria-label={`${DAY_LABELS[d.dayOfWeek]} end time ${idx + 1}`}
                              className="h-8 w-36 text-xs"
                            >
                              {endChoices.map((t) => (
                                <option key={t} value={t}>
                                  {formatTimeOption(t, use24h)}
                                </option>
                              ))}
                            </Select>
                            {d.intervals.length > 1 && (
                              <button
                                type="button"
                                aria-label={`Remove interval ${idx + 1} on ${DAY_LABELS[d.dayOfWeek]}`}
                                onClick={() => removeInterval(d.dayOfWeek, idx)}
                                className="rounded-md p-1 text-faint transition-colors hover:bg-danger-soft hover:text-danger"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        );
                      })}

                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          icon={<Plus className="h-3.5 w-3.5" />}
                          disabled={d.intervals.length >= 6}
                          onClick={() => addInterval(d.dayOfWeek)}
                        >
                          Add interval
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          icon={<Copy className="h-3.5 w-3.5" />}
                          onClick={() => copyToAllWeekdays(d.dayOfWeek)}
                        >
                          Copy to all weekdays
                        </Button>
                      </div>

                      {err && <div className="text-xs font-medium text-danger">{err}</div>}
                    </div>
                  ) : (
                    <div className="flex-1 pt-1 text-xs text-faint">Unavailable</div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <div className="flex justify-end">
          <Button
            variant="primary"
            size="sm"
            loading={busy === 'save-avail'}
            disabled={dayErrors.size > 0}
            onClick={handleSave}
          >
            Save availability
          </Button>
        </div>
      </div>
    </Card>
  );
}
