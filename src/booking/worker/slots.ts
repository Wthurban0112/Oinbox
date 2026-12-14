// Pure TypeScript timezone-aware slot computation using V8 Intl.DateTimeFormat (DST-safe).
import { badRequest } from '../../worker/lib/errors';
import type { AvailabilityDay, AvailableSlot } from '../shared/types';

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function parseHhMm(value: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) throw badRequest(`Time "${value}" must be in HH:MM format.`);
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (hours === 24 && minutes === 0) return 1440;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) throw badRequest(`Invalid time "${value}".`);
  return hours * 60 + minutes;
}

function tzParts(epochMs: number, timeZone: string) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const map: Record<string, string> = {};
  for (const p of fmt.formatToParts(new Date(epochMs))) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour === '24' ? '0' : map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

// Converts a wall-clock YYYY-MM-DD + minutes-from-midnight in `timeZone` into true UTC epoch ms.
// Uses iterative Intl.DateTimeFormat offset convergence (3 passes handles DST transitions cleanly).
export function zonedMinutesToUtc(dateStr: string, minutes: number, timeZone: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) throw badRequest('Date must be in YYYY-MM-DD format.');
  const tz = isValidTimezone(timeZone) ? timeZone : 'UTC';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;

  const desiredAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = desiredAsUtc;
  for (let i = 0; i < 3; i++) {
    const actual = tzParts(guess, tz);
    const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
    const diff = desiredAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function formatDateInTz(epochMs: number, timeZone: string): string {
  const tz = isValidTimezone(timeZone) ? timeZone : 'UTC';
  const p = tzParts(epochMs, tz);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function addDays(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

// Resolves the day of week (0=Sun..6=Sat) for YYYY-MM-DD at noon in the host's configured IANA timezone.
export function dayOfWeekInTimezone(dateStr: string, timeZone: string): number {
  const tz = isValidTimezone(timeZone) ? timeZone : 'UTC';
  const noonUtc = zonedMinutesToUtc(dateStr, 720, tz);
  const short = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(new Date(noonUtc));
  if (short in WEEKDAY_INDEX) return WEEKDAY_INDEX[short];
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function formatFriendlyRange(startTimeUtc: number, endTimeUtc: number, timeZone: string): string {
  const tz = isValidTimezone(timeZone) ? timeZone : 'UTC';
  const dateFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  const timeFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  return `${dateFmt.format(new Date(startTimeUtc))}, ${timeFmt.format(new Date(startTimeUtc))} - ${timeFmt.format(new Date(endTimeUtc))}`;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

export function computeSlotsFromAvailability(params: {
  timezone: string;
  days: AvailabilityDay[];
  durationMinutes: number;
  busyIntervals: Array<{ start: number; end: number }>;
  bufferMinutes?: number;
  fromDate: string;
  toDate: string;
  nowMs?: number;
  minNoticeMinutes?: number;
  maxDaysAhead?: number;
}): AvailableSlot[] {
  const { timezone, days, durationMinutes, busyIntervals, fromDate, toDate } = params;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
    throw badRequest('from and to dates must be YYYY-MM-DD.');
  }

  const nowMs = params.nowMs ?? Date.now();
  const minNoticeMs = (params.minNoticeMinutes ?? 15) * 60_000;
  const maxDaysAhead = params.maxDaysAhead ?? 60;
  const bufferMin = Math.max(0, Math.min(120, Math.round(params.bufferMinutes ?? 0)));
  const bufferMs = bufferMin * 60_000;
  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  const todayInTz = formatDateInTz(nowMs, tz);
  const maxDate = addDays(todayInTz, maxDaysAhead);

  const clampedFrom = fromDate < todayInTz ? todayInTz : fromDate;
  const clampedTo = toDate > maxDate ? maxDate : toDate;
  if (clampedFrom > clampedTo) return [];

  const maxSpanEnd = addDays(clampedFrom, 35);
  const finalTo = clampedTo > maxSpanEnd ? maxSpanEnd : clampedTo;

  const dayMap = new Map(days.map((d) => [d.dayOfWeek, d]));
  const earliestAllowed = nowMs + minNoticeMs;
  const durationMs = durationMinutes * 60_000;
  const baseStep = durationMinutes < 30 ? durationMinutes : 30;
  const stepMin = bufferMin > 0 ? Math.max(5, gcd(baseStep, bufferMin)) : baseStep;

  const slots: AvailableSlot[] = [];
  const seenStarts = new Set<number>();
  let cursor = clampedFrom;
  while (cursor <= finalTo) {
    const dow = dayOfWeekInTimezone(cursor, tz);
    const rule = dayMap.get(dow);
    if (rule && rule.isEnabled) {
      const rawIntervals =
        rule.intervals && rule.intervals.length > 0
          ? rule.intervals
          : [{ startTime: rule.startTime || '09:00', endTime: rule.endTime || '17:00' }];
      const parsedIntervals = rawIntervals
        .map((iv) => ({ startMin: parseHhMm(iv.startTime), endMin: parseHhMm(iv.endTime) }))
        .filter((iv) => iv.endMin > iv.startMin)
        .sort((a, b) => a.startMin - b.startMin);

      for (const iv of parsedIntervals) {
        for (let m = iv.startMin; m + durationMinutes <= iv.endMin; m += stepMin) {
          const startTimeUtc = zonedMinutesToUtc(cursor, m, tz);
          if (seenStarts.has(startTimeUtc)) continue;
          const endTimeUtc = startTimeUtc + durationMs;
          if (startTimeUtc < earliestAllowed) continue;
          const overlaps = busyIntervals.some(
            (b) => startTimeUtc < b.end + bufferMs && endTimeUtc > b.start - bufferMs,
          );
          if (overlaps) continue;
          seenStarts.add(startTimeUtc);
          slots.push({
            startTimeUtc,
            endTimeUtc,
            startIso: new Date(startTimeUtc).toISOString(),
            endIso: new Date(endTimeUtc).toISOString(),
            date: cursor,
          });
        }
      }
    }
    cursor = addDays(cursor, 1);
  }
  return slots;
}
