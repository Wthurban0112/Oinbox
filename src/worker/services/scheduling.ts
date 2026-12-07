// Phase 1: Scheduling & Booking service.
// Handles booking event types, timezone-aware availability slot computation, conflict-free
// bookings, RFC 5545 .ics calendar invites, and automatic email confirmations.
import { Buffer } from 'node:buffer';
import type { Env } from '../env';
import type { SessionUser } from '../types';
import { all, first, run } from '../db/db';
import { loadSettings } from '../db/settings';
import { accessibleMailboxes, assertMailbox } from '../auth/access';
import { randomToken } from '../lib/crypto';
import { badRequest, conflict, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { domainOf, isValidAddress, normalizeAddress } from '../mail/address';
import { escapeHtml } from '../mail/html';
import { sendTransactionalEmail } from './send';

export interface AvailabilityRule {
  dayOfWeek: number; // 0 (Sun) .. 6 (Sat)
  startMin: number; // 0 .. 1439
  endMin: number; // 1 .. 1440
}

export interface AvailabilityOverride {
  date: string; // YYYY-MM-DD
  isUnavailable: boolean;
  startMin: number | null;
  endMin: number | null;
}

export interface BookingTypeRow {
  id: number;
  user_id: number;
  mailbox_id: number;
  slug: string;
  title: string;
  description: string;
  duration_min: number;
  buffer_before_min: number;
  buffer_after_min: number;
  min_notice_min: number;
  max_days_ahead: number;
  timezone: string;
  location: string;
  active: number;
  created_at: number;
  updated_at: number;
}

export interface BookingRow {
  id: number;
  booking_type_id: number;
  mailbox_id: number;
  uid: string;
  cancel_token: string;
  guest_name: string;
  guest_email: string;
  guest_timezone: string;
  notes: string;
  start_at: number;
  end_at: number;
  status: 'confirmed' | 'cancelled';
  cancelled_at: number | null;
  cancel_reason: string | null;
  ics_sent: number;
  created_at: number;
}

export interface BookingTypeSummary {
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
  overrides: AvailabilityOverride[];
  upcomingCount: number;
  publicUrl: string;
  createdAt: number;
}

export interface AvailableSlot {
  startAt: number;
  endAt: number;
  startIso: string;
  endIso: string;
  date: string; // YYYY-MM-DD in booking type's timezone
}

export const DEFAULT_WEEKLY_RULES: AvailabilityRule[] = [
  { dayOfWeek: 1, startMin: 9 * 60, endMin: 17 * 60 },
  { dayOfWeek: 2, startMin: 9 * 60, endMin: 17 * 60 },
  { dayOfWeek: 3, startMin: 9 * 60, endMin: 17 * 60 },
  { dayOfWeek: 4, startMin: 9 * 60, endMin: 17 * 60 },
  { dayOfWeek: 5, startMin: 9 * 60, endMin: 17 * 60 },
];

// ── Timezone helpers (Intl-based, DST-safe inside Cloudflare Workers) ────────────────────────

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function tzParts(epochMs: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const map: Record<string, string> = {};
  for (const p of fmt.formatToParts(new Date(epochMs))) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour === '24' ? '0' : map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
    weekday: weekdays[map.weekday] ?? 0,
  };
}

// Converts a wall-clock YYYY-MM-DD + minutes-from-midnight in `timeZone` into UTC epoch ms.
export function zonedMinutesToUtc(dateStr: string, minutes: number, timeZone: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) throw badRequest('Date must be in YYYY-MM-DD format.');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;

  let guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  // Two refinement passes converge cleanly across all DST transitions.
  for (let i = 0; i < 2; i++) {
    const actual = tzParts(guess, timeZone);
    const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
    const desiredAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
    const diff = desiredAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function formatDateInTz(epochMs: number, timeZone: string): string {
  const p = tzParts(epochMs, timeZone);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function formatFriendlyRange(startAt: number, endAt: number, timeZone: string): string {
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
  return `${dateFmt.format(new Date(startAt))}, ${timeFmt.format(new Date(startAt))} – ${timeFmt.format(new Date(endAt))}`;
}

function addDays(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function dayOfWeekForDate(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

// ── RFC 5545 .ics calendar invite builder ────────────────────────────────────────────────────

function icsTimestamp(epochMs: number): string {
  const d = new Date(epochMs);
  return (
    String(d.getUTCFullYear()).padStart(4, '0') +
    String(d.getUTCMonth() + 1).padStart(2, '0') +
    String(d.getUTCDate()).padStart(2, '0') +
    'T' +
    String(d.getUTCHours()).padStart(2, '0') +
    String(d.getUTCMinutes()).padStart(2, '0') +
    String(d.getUTCSeconds()).padStart(2, '0') +
    'Z'
  );
}

function icsEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

function foldIcsLine(line: string): string {
  const max = 72;
  if (line.length <= max) return line;
  const parts: string[] = [];
  let i = 0;
  while (i < line.length) {
    const chunkLen = i === 0 ? max : max - 1;
    parts.push((i === 0 ? '' : ' ') + line.slice(i, i + chunkLen));
    i += chunkLen;
  }
  return parts.join('\r\n');
}

export function buildIcsInvite(input: {
  uid: string;
  method: 'REQUEST' | 'CANCEL';
  sequence?: number;
  startAt: number;
  endAt: number;
  summary: string;
  description: string;
  location?: string;
  organizerName: string;
  organizerEmail: string;
  attendeeName: string;
  attendeeEmail: string;
}): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//OpenInbox//Scheduling//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${input.method}`,
    'BEGIN:VEVENT',
    `UID:${input.uid}`,
    `DTSTAMP:${icsTimestamp(Date.now())}`,
    `DTSTART:${icsTimestamp(input.startAt)}`,
    `DTEND:${icsTimestamp(input.endAt)}`,
    `SEQUENCE:${input.sequence ?? (input.method === 'CANCEL' ? 1 : 0)}`,
    `STATUS:${input.method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    `SUMMARY:${icsEscape(input.summary)}`,
    `DESCRIPTION:${icsEscape(input.description)}`,
  ];
  if (input.location?.trim()) lines.push(`LOCATION:${icsEscape(input.location.trim())}`);
  lines.push(
    `ORGANIZER;CN="${input.organizerName.replace(/"/g, '')}":mailto:${input.organizerEmail}`,
    `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=${input.method === 'CANCEL' ? 'DECLINED' : 'ACCEPTED'};CN="${input.attendeeName.replace(/"/g, '')}":mailto:${input.attendeeEmail}`,
    'END:VEVENT',
    'END:VCALENDAR',
  );
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}

// ── Booking type CRUD & validation ───────────────────────────────────────────────────────────

export function normalizeSlug(raw: string): string {
  const slug = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (slug.length < 2) throw badRequest('Booking slug must be at least 2 characters (letters, numbers, hyphens).');
  return slug;
}

function validateRules(rules: AvailabilityRule[]): AvailabilityRule[] {
  const cleaned: AvailabilityRule[] = [];
  for (const r of rules) {
    const day = Number(r.dayOfWeek);
    const start = Number(r.startMin);
    const end = Number(r.endMin);
    if (!Number.isInteger(day) || day < 0 || day > 6) throw badRequest('Day of week must be between 0 (Sun) and 6 (Sat).');
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 1440 || end <= start) {
      throw badRequest('Availability window must have a valid start time before end time.');
    }
    cleaned.push({ dayOfWeek: day, startMin: start, endMin: end });
  }
  return cleaned;
}

export function publicBookingUrl(appUrl: string | null, slug: string): string {
  const base = (appUrl ?? '').replace(/\/+$/, '');
  return base ? `${base}/book/${slug}` : `/book/${slug}`;
}

export async function listBookingTypes(env: Env, user: SessionUser): Promise<BookingTypeSummary[]> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const rows = await all<BookingTypeRow & { mailbox_address: string; host_name: string }>(
    db,
    `SELECT bt.*, m.address AS mailbox_address, COALESCE(NULLIF(m.display_name, ''), u.name) AS host_name
       FROM booking_types bt
       JOIN mailboxes m ON m.id = bt.mailbox_id
       JOIN users u ON u.id = bt.user_id
      WHERE bt.user_id = ?
      ORDER BY bt.created_at DESC`,
    user.id,
  );
  if (!rows.length) return [];

  const ids = rows.map((r) => r.id);
  const qs = ids.map(() => '?').join(',');
  const [rulesRows, overrideRows, countRows] = await Promise.all([
    all<{ booking_type_id: number; day_of_week: number; start_min: number; end_min: number }>(
      db,
      `SELECT booking_type_id, day_of_week, start_min, end_min FROM availability_rules WHERE booking_type_id IN (${qs}) ORDER BY day_of_week, start_min`,
      ...ids,
    ),
    all<{ booking_type_id: number; date: string; is_unavailable: number; start_min: number | null; end_min: number | null }>(
      db,
      `SELECT booking_type_id, date, is_unavailable, start_min, end_min FROM availability_overrides WHERE booking_type_id IN (${qs}) ORDER BY date`,
      ...ids,
    ),
    all<{ booking_type_id: number; cnt: number }>(
      db,
      `SELECT booking_type_id, COUNT(*) AS cnt FROM bookings WHERE booking_type_id IN (${qs}) AND status = 'confirmed' AND start_at >= ? GROUP BY booking_type_id`,
      ...ids,
      Date.now(),
    ),
  ]);

  const rulesByType = new Map<number, AvailabilityRule[]>();
  for (const r of rulesRows) {
    const list = rulesByType.get(r.booking_type_id) ?? [];
    list.push({ dayOfWeek: r.day_of_week, startMin: r.start_min, endMin: r.end_min });
    rulesByType.set(r.booking_type_id, list);
  }
  const overridesByType = new Map<number, AvailabilityOverride[]>();
  for (const o of overrideRows) {
    const list = overridesByType.get(o.booking_type_id) ?? [];
    list.push({ date: o.date, isUnavailable: !!o.is_unavailable, startMin: o.start_min, endMin: o.end_min });
    overridesByType.set(o.booking_type_id, list);
  }
  const countByType = new Map<number, number>(countRows.map((c) => [c.booking_type_id, c.cnt]));

  return rows.map((r) => ({
    id: r.id,
    mailboxId: r.mailbox_id,
    mailboxAddress: r.mailbox_address,
    hostName: r.host_name,
    slug: r.slug,
    title: r.title,
    description: r.description,
    durationMin: r.duration_min,
    bufferBeforeMin: r.buffer_before_min,
    bufferAfterMin: r.buffer_after_min,
    minNoticeMin: r.min_notice_min,
    maxDaysAhead: r.max_days_ahead,
    timezone: r.timezone,
    location: r.location,
    active: !!r.active,
    rules: rulesByType.get(r.id) ?? [],
    overrides: overridesByType.get(r.id) ?? [],
    upcomingCount: countByType.get(r.id) ?? 0,
    publicUrl: publicBookingUrl(settings.appUrl, r.slug),
    createdAt: r.created_at,
  }));
}

export async function createBookingType(
  env: Env,
  user: SessionUser,
  input: {
    mailboxId?: number;
    slug?: string;
    title: string;
    description?: string;
    durationMin?: number;
    bufferBeforeMin?: number;
    bufferAfterMin?: number;
    minNoticeMin?: number;
    maxDaysAhead?: number;
    timezone?: string;
    location?: string;
    rules?: AvailabilityRule[];
  },
): Promise<BookingTypeSummary> {
  const db = env.DB;
  const access = await accessibleMailboxes(db, user);
  const mailboxId = input.mailboxId ?? access[0]?.mailboxId;
  if (!mailboxId) throw badRequest('You need at least one mailbox before creating a booking type.');
  await assertMailbox(db, user, mailboxId);

  const title = input.title.trim().slice(0, 120);
  if (!title) throw badRequest('Title is required.');
  const slug = normalizeSlug(input.slug?.trim() || `${title}-${Math.floor(Math.random() * 900 + 100)}`);
  const existing = await first(db, 'SELECT 1 FROM booking_types WHERE slug = ?', slug);
  if (existing) throw conflict(`Booking link "/book/${slug}" is already taken. Choose another slug.`);

  const durationMin = Math.min(Math.max(Number(input.durationMin) || 30, 5), 480);
  const bufferBeforeMin = Math.min(Math.max(Number(input.bufferBeforeMin) || 0, 0), 240);
  const bufferAfterMin = Math.min(Math.max(Number(input.bufferAfterMin) || 0, 0), 240);
  const minNoticeMin = Math.max(Number(input.minNoticeMin ?? 60) || 0, 0);
  const maxDaysAhead = Math.min(Math.max(Number(input.maxDaysAhead) || 30, 1), 365);
  const timezone = (input.timezone?.trim() || 'UTC').slice(0, 80);
  if (!isValidTimezone(timezone)) throw badRequest(`Invalid timezone: ${timezone}`);

  const rules = validateRules(input.rules?.length ? input.rules : DEFAULT_WEEKLY_RULES);
  const id = newId();
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO booking_types
          (id, user_id, mailbox_id, slug, title, description, duration_min, buffer_before_min, buffer_after_min, min_notice_min, max_days_ahead, timezone, location, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .bind(
        id,
        user.id,
        mailboxId,
        slug,
        title,
        (input.description ?? '').trim().slice(0, 2000),
        durationMin,
        bufferBeforeMin,
        bufferAfterMin,
        minNoticeMin,
        maxDaysAhead,
        timezone,
        (input.location ?? '').trim().slice(0, 500),
        now,
        now,
      ),
  ];
  for (const r of rules) {
    stmts.push(
      db
        .prepare('INSERT INTO availability_rules (id, booking_type_id, day_of_week, start_min, end_min) VALUES (?, ?, ?, ?, ?)')
        .bind(newId(), id, r.dayOfWeek, r.startMin, r.endMin),
    );
  }
  await db.batch(stmts);
  const list = await listBookingTypes(env, user);
  const created = list.find((b) => b.id === id);
  if (!created) throw notFound('Booking type not found.');
  return created;
}

export async function updateBookingType(
  env: Env,
  user: SessionUser,
  id: number,
  patch: {
    mailboxId?: number;
    slug?: string;
    title?: string;
    description?: string;
    durationMin?: number;
    bufferBeforeMin?: number;
    bufferAfterMin?: number;
    minNoticeMin?: number;
    maxDaysAhead?: number;
    timezone?: string;
    location?: string;
    active?: boolean;
    rules?: AvailabilityRule[];
  },
): Promise<BookingTypeSummary> {
  const db = env.DB;
  const existing = await first<BookingTypeRow>(db, 'SELECT * FROM booking_types WHERE id = ? AND user_id = ?', id, user.id);
  if (!existing) throw notFound('Booking type not found.');

  let mailboxId = existing.mailbox_id;
  if (patch.mailboxId !== undefined) {
    await assertMailbox(db, user, patch.mailboxId);
    mailboxId = patch.mailboxId;
  }

  let slug = existing.slug;
  if (patch.slug !== undefined) {
    slug = normalizeSlug(patch.slug);
    if (slug !== existing.slug) {
      const taken = await first(db, 'SELECT 1 FROM booking_types WHERE slug = ? AND id != ?', slug, id);
      if (taken) throw conflict(`Booking link "/book/${slug}" is already taken.`);
    }
  }

  const timezone = patch.timezone !== undefined ? patch.timezone.trim() : existing.timezone;
  if (!isValidTimezone(timezone)) throw badRequest(`Invalid timezone: ${timezone}`);

  const title = patch.title !== undefined ? patch.title.trim().slice(0, 120) : existing.title;
  if (!title) throw badRequest('Title is required.');

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE booking_types
            SET mailbox_id = ?, slug = ?, title = ?, description = ?, duration_min = ?,
                buffer_before_min = ?, buffer_after_min = ?, min_notice_min = ?, max_days_ahead = ?,
                timezone = ?, location = ?, active = ?, updated_at = ?
          WHERE id = ?`,
      )
      .bind(
        mailboxId,
        slug,
        title,
        patch.description !== undefined ? patch.description.trim().slice(0, 2000) : existing.description,
        patch.durationMin !== undefined ? Math.min(Math.max(Number(patch.durationMin) || 30, 5), 480) : existing.duration_min,
        patch.bufferBeforeMin !== undefined ? Math.min(Math.max(Number(patch.bufferBeforeMin) || 0, 0), 240) : existing.buffer_before_min,
        patch.bufferAfterMin !== undefined ? Math.min(Math.max(Number(patch.bufferAfterMin) || 0, 0), 240) : existing.buffer_after_min,
        patch.minNoticeMin !== undefined ? Math.max(Number(patch.minNoticeMin) || 0, 0) : existing.min_notice_min,
        patch.maxDaysAhead !== undefined ? Math.min(Math.max(Number(patch.maxDaysAhead) || 30, 1), 365) : existing.max_days_ahead,
        timezone,
        patch.location !== undefined ? patch.location.trim().slice(0, 500) : existing.location,
        patch.active !== undefined ? (patch.active ? 1 : 0) : existing.active,
        Date.now(),
        id,
      ),
  ];

  if (patch.rules !== undefined) {
    const validated = validateRules(patch.rules);
    stmts.push(db.prepare('DELETE FROM availability_rules WHERE booking_type_id = ?').bind(id));
    for (const r of validated) {
      stmts.push(
        db
          .prepare('INSERT INTO availability_rules (id, booking_type_id, day_of_week, start_min, end_min) VALUES (?, ?, ?, ?, ?)')
          .bind(newId(), id, r.dayOfWeek, r.startMin, r.endMin),
      );
    }
  }

  await db.batch(stmts);
  const list = await listBookingTypes(env, user);
  const updated = list.find((b) => b.id === id);
  if (!updated) throw notFound('Booking type not found.');
  return updated;
}

export async function deleteBookingType(env: Env, user: SessionUser, id: number): Promise<void> {
  const res = await run(env.DB, 'DELETE FROM booking_types WHERE id = ? AND user_id = ?', id, user.id);
  if (!res.meta.changes) throw notFound('Booking type not found.');
}

export async function setAvailabilityOverride(
  env: Env,
  user: SessionUser,
  bookingTypeId: number,
  input: { date: string; isUnavailable?: boolean; startMin?: number | null; endMin?: number | null; remove?: boolean },
): Promise<void> {
  const db = env.DB;
  const bt = await first<{ id: number }>(db, 'SELECT id FROM booking_types WHERE id = ? AND user_id = ?', bookingTypeId, user.id);
  if (!bt) throw notFound('Booking type not found.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw badRequest('Date must be YYYY-MM-DD.');

  if (input.remove) {
    await run(db, 'DELETE FROM availability_overrides WHERE booking_type_id = ? AND date = ?', bookingTypeId, input.date);
    return;
  }

  const isUnavailable = input.isUnavailable ?? true;
  if (!isUnavailable) {
    if (input.startMin == null || input.endMin == null || input.endMin <= input.startMin) {
      throw badRequest('Custom date override requires valid startMin and endMin.');
    }
  }
  await run(
    db,
    `INSERT INTO availability_overrides (id, booking_type_id, date, is_unavailable, start_min, end_min)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (booking_type_id, date) DO UPDATE SET
       is_unavailable = excluded.is_unavailable,
       start_min = excluded.start_min,
       end_min = excluded.end_min`,
    newId(),
    bookingTypeId,
    input.date,
    isUnavailable ? 1 : 0,
    isUnavailable ? null : input.startMin ?? null,
    isUnavailable ? null : input.endMin ?? null,
  );
}

// ── Public lookup & slot generation ──────────────────────────────────────────────────────────

export interface PublicBookingTypeInfo {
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

export async function getPublicBookingType(env: Env, slug: string): Promise<PublicBookingTypeInfo> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const row = await first<BookingTypeRow & { mailbox_address: string; host_name: string }>(
    db,
    `SELECT bt.*, m.address AS mailbox_address, COALESCE(NULLIF(m.display_name, ''), u.name) AS host_name
       FROM booking_types bt
       JOIN mailboxes m ON m.id = bt.mailbox_id
       JOIN users u ON u.id = bt.user_id
      WHERE bt.slug = ? AND bt.active = 1`,
    slug.toLowerCase().trim(),
  );
  if (!row) throw notFound('Booking page not found.');
  const rules = await all<{ day_of_week: number }>(db, 'SELECT DISTINCT day_of_week FROM availability_rules WHERE booking_type_id = ? ORDER BY day_of_week', row.id);
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    durationMin: row.duration_min,
    maxDaysAhead: row.max_days_ahead,
    minNoticeMin: row.min_notice_min,
    timezone: row.timezone,
    location: row.location,
    hostName: row.host_name,
    hostEmail: row.mailbox_address,
    enabledDays: rules.map((r) => r.day_of_week),
    instanceName: settings.instanceName,
  };
}

export async function computeAvailableSlots(
  db: D1Database,
  bookingType: BookingTypeRow,
  fromDate: string,
  toDate: string,
  nowMs = Date.now(),
): Promise<AvailableSlot[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
    throw badRequest('from and to dates must be YYYY-MM-DD.');
  }
  const tz = isValidTimezone(bookingType.timezone) ? bookingType.timezone : 'UTC';
  const todayInTz = formatDateInTz(nowMs, tz);
  const maxDate = addDays(todayInTz, bookingType.max_days_ahead);

  const clampedFrom = fromDate < todayInTz ? todayInTz : fromDate;
  const clampedTo = toDate > maxDate ? maxDate : toDate;
  if (clampedFrom > clampedTo) return [];

  // Limit query span to 31 days per request.
  const maxSpanEnd = addDays(clampedFrom, 31);
  const finalTo = clampedTo > maxSpanEnd ? maxSpanEnd : clampedTo;

  const [rules, overrides] = await Promise.all([
    all<{ day_of_week: number; start_min: number; end_min: number }>(
      db,
      'SELECT day_of_week, start_min, end_min FROM availability_rules WHERE booking_type_id = ? ORDER BY start_min',
      bookingType.id,
    ),
    all<{ date: string; is_unavailable: number; start_min: number | null; end_min: number | null }>(
      db,
      'SELECT date, is_unavailable, start_min, end_min FROM availability_overrides WHERE booking_type_id = ? AND date >= ? AND date <= ?',
      bookingType.id,
      clampedFrom,
      finalTo,
    ),
  ]);

  const overrideMap = new Map(overrides.map((o) => [o.date, o]));

  // Load ALL confirmed bookings for this host across all their booking types so the host is never double-booked.
  const windowStartUtc = zonedMinutesToUtc(clampedFrom, 0, tz) - 24 * 60 * 60 * 1000;
  const windowEndUtc = zonedMinutesToUtc(finalTo, 1440, tz) + 24 * 60 * 60 * 1000;
  const busyRows = await all<{ start_at: number; end_at: number; buffer_before_min: number; buffer_after_min: number }>(
    db,
    `SELECT b.start_at, b.end_at, bt.buffer_before_min, bt.buffer_after_min
       FROM bookings b
       JOIN booking_types bt ON bt.id = b.booking_type_id
      WHERE bt.user_id = ? AND b.status = 'confirmed' AND b.end_at > ? AND b.start_at < ?`,
    bookingType.user_id,
    windowStartUtc,
    windowEndUtc,
  );

  const busyIntervals = busyRows.map((b) => ({
    start: b.start_at - b.buffer_before_min * 60_000,
    end: b.end_at + b.buffer_after_min * 60_000,
  }));

  const earliestAllowed = nowMs + bookingType.min_notice_min * 60_000;
  const durationMs = bookingType.duration_min * 60_000;
  const bufBeforeMs = bookingType.buffer_before_min * 60_000;
  const bufAfterMs = bookingType.buffer_after_min * 60_000;
  const stepMin = bookingType.duration_min < 30 ? bookingType.duration_min : 30;

  const slots: AvailableSlot[] = [];
  let cursor = clampedFrom;
  while (cursor <= finalTo) {
    const ov = overrideMap.get(cursor);
    let windows: Array<{ startMin: number; endMin: number }> = [];
    if (ov) {
      if (!ov.is_unavailable && ov.start_min != null && ov.end_min != null) {
        windows = [{ startMin: ov.start_min, endMin: ov.end_min }];
      }
    } else {
      const dow = dayOfWeekForDate(cursor);
      windows = rules.filter((r) => r.day_of_week === dow).map((r) => ({ startMin: r.start_min, endMin: r.end_min }));
    }

    for (const w of windows) {
      for (let m = w.startMin; m + bookingType.duration_min <= w.endMin; m += stepMin) {
        const startAt = zonedMinutesToUtc(cursor, m, tz);
        const endAt = startAt + durationMs;
        if (startAt < earliestAllowed) continue;

        const blockStart = startAt - bufBeforeMs;
        const blockEnd = endAt + bufAfterMs;
        const overlaps = busyIntervals.some((b) => blockStart < b.end && blockEnd > b.start);
        if (overlaps) continue;

        slots.push({
          startAt,
          endAt,
          startIso: new Date(startAt).toISOString(),
          endIso: new Date(endAt).toISOString(),
          date: cursor,
        });
      }
    }
    cursor = addDays(cursor, 1);
  }
  return slots;
}

export async function getPublicAvailableSlots(env: Env, slug: string, fromDate: string, toDate: string): Promise<AvailableSlot[]> {
  const row = await first<BookingTypeRow>(env.DB, 'SELECT * FROM booking_types WHERE slug = ? AND active = 1', slug.toLowerCase().trim());
  if (!row) throw notFound('Booking page not found.');
  return computeAvailableSlots(env.DB, row, fromDate, toDate);
}

// ── Creating & cancelling bookings + automatic .ics emails ───────────────────────────────────

export interface BookingConfirmation {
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

export async function createPublicBooking(
  env: Env,
  slug: string,
  input: {
    startIso: string;
    guestName: string;
    guestEmail: string;
    guestTimezone?: string;
    notes?: string;
  },
): Promise<BookingConfirmation> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const bt = await first<BookingTypeRow & { mailbox_address: string; host_name: string }>(
    db,
    `SELECT bt.*, m.address AS mailbox_address, COALESCE(NULLIF(m.display_name, ''), u.name) AS host_name
       FROM booking_types bt
       JOIN mailboxes m ON m.id = bt.mailbox_id
       JOIN users u ON u.id = bt.user_id
      WHERE bt.slug = ? AND bt.active = 1`,
    slug.toLowerCase().trim(),
  );
  if (!bt) throw notFound('Booking page not found.');

  const guestName = input.guestName.trim().slice(0, 120);
  const guestEmail = normalizeAddress(input.guestEmail);
  if (!guestName) throw badRequest('Please enter your name.');
  if (!isValidAddress(guestEmail)) throw badRequest('Please enter a valid email address.');

  const startAt = Date.parse(input.startIso);
  if (!Number.isFinite(startAt)) throw badRequest('Invalid start time.');
  const tz = isValidTimezone(bt.timezone) ? bt.timezone : 'UTC';
  const guestTz = input.guestTimezone && isValidTimezone(input.guestTimezone) ? input.guestTimezone : tz;
  const slotDate = formatDateInTz(startAt, tz);

  // Verify the requested slot is actually open right now.
  const openSlots = await computeAvailableSlots(db, bt, slotDate, slotDate);
  const matched = openSlots.find((s) => s.startAt === startAt);
  if (!matched) throw conflict('That time slot is no longer available. Please pick another time.');

  const id = newId();
  const now = Date.now();
  const cancelToken = randomToken(24);
  const uid = `oinbox-${randomToken(12)}@${domainOf(bt.mailbox_address) || 'openinbox.local'}`;
  const notes = (input.notes ?? '').trim().slice(0, 2000);

  await run(
    db,
    `INSERT INTO bookings
      (id, booking_type_id, mailbox_id, uid, cancel_token, guest_name, guest_email, guest_timezone, notes, start_at, end_at, status, ics_sent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', 0, ?)`,
    id,
    bt.id,
    bt.mailbox_id,
    uid,
    cancelToken,
    guestName,
    guestEmail,
    guestTz,
    notes,
    matched.startAt,
    matched.endAt,
    now,
  );

  // Build RFC 5545 .ics calendar invite and send confirmation emails.
  const friendlyTimeGuest = formatFriendlyRange(matched.startAt, matched.endAt, guestTz);
  const friendlyTimeHost = formatFriendlyRange(matched.startAt, matched.endAt, tz);
  const baseUrl = (settings.appUrl ?? '').replace(/\/+$/, '');
  const icsDownloadPath = `/api/public/book/ics/${cancelToken}`;
  const cancelUrl = baseUrl ? `${baseUrl}/book/${bt.slug}?cancel=${cancelToken}` : `/book/${bt.slug}?cancel=${cancelToken}`;

  const descLines = [
    `Meeting: ${bt.title}`,
    `Host: ${bt.host_name} (${bt.mailbox_address})`,
    `Guest: ${guestName} (${guestEmail})`,
    bt.location ? `Location: ${bt.location}` : '',
    notes ? `Notes: ${notes}` : '',
    `Cancel or manage: ${cancelUrl}`,
  ].filter(Boolean);

  const ics = buildIcsInvite({
    uid,
    method: 'REQUEST',
    sequence: 0,
    startAt: matched.startAt,
    endAt: matched.endAt,
    summary: `${bt.title} — ${bt.host_name} & ${guestName}`,
    description: descLines.join('\n'),
    location: bt.location,
    organizerName: bt.host_name,
    organizerEmail: bt.mailbox_address,
    attendeeName: guestName,
    attendeeEmail: guestEmail,
  });

  const icsBytes = new Uint8Array(Buffer.from(ics, 'utf8'));
  const icsAttachment = {
    filename: 'invite.ics',
    contentType: 'text/calendar; charset=utf-8; method=REQUEST',
    content: icsBytes,
  };

  const guestText = [
    `Hi ${guestName},`,
    '',
    `Your booking for "${bt.title}" with ${bt.host_name} is confirmed.`,
    '',
    `When: ${friendlyTimeGuest}`,
    bt.location ? `Where: ${bt.location}` : '',
    notes ? `Notes: ${notes}` : '',
    '',
    'A calendar invite (.ics) is attached to this email.',
    `Need to cancel? ${cancelUrl}`,
  ]
    .filter((l, i, arr) => l !== '' || arr[i - 1] !== '')
    .join('\n');

  const guestHtml = `<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.55;color:#111">
    <p>Hi ${escapeHtml(guestName)},</p>
    <p>Your booking for <strong>${escapeHtml(bt.title)}</strong> with ${escapeHtml(bt.host_name)} is confirmed.</p>
    <p><strong>When:</strong> ${escapeHtml(friendlyTimeGuest)}${bt.location ? `<br/><strong>Where:</strong> ${escapeHtml(bt.location)}` : ''}${notes ? `<br/><strong>Notes:</strong> ${escapeHtml(notes)}` : ''}</p>
    <p>A calendar invite (<code>invite.ics</code>) is attached to this email.</p>
    <p style="font-size:12px;color:#555">Need to cancel? <a href="${escapeHtml(cancelUrl)}">Cancel booking</a></p>
  </div>`;

  const hostText = [
    `New booking confirmed: ${bt.title}`,
    '',
    `Guest: ${guestName} <${guestEmail}>`,
    `When: ${friendlyTimeHost}`,
    bt.location ? `Location: ${bt.location}` : '',
    notes ? `Notes: ${notes}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const [guestRes] = await Promise.all([
    sendTransactionalEmail(env, {
      mailboxId: bt.mailbox_id,
      from: { name: bt.host_name, address: bt.mailbox_address },
      to: [{ name: guestName, address: guestEmail }],
      subject: `Confirmed: ${bt.title} (${friendlyTimeGuest})`,
      text: guestText,
      html: guestHtml,
      attachments: [icsAttachment],
    }),
    sendTransactionalEmail(env, {
      mailboxId: bt.mailbox_id,
      from: { name: bt.host_name, address: bt.mailbox_address },
      to: [{ name: bt.host_name, address: bt.mailbox_address }],
      subject: `New Booking: ${bt.title} with ${guestName}`,
      text: hostText,
      attachments: [icsAttachment],
    }),
  ]);

  if (guestRes.sent) {
    await run(db, 'UPDATE bookings SET ics_sent = 1 WHERE id = ?', id);
  }

  return {
    id,
    uid,
    cancelToken,
    title: bt.title,
    hostName: bt.host_name,
    hostEmail: bt.mailbox_address,
    guestName,
    guestEmail,
    guestTimezone: guestTz,
    location: bt.location,
    notes,
    startAt: matched.startAt,
    endAt: matched.endAt,
    startIso: matched.startIso,
    endIso: matched.endIso,
    status: 'confirmed',
    icsSent: guestRes.sent,
    icsDownloadUrl: icsDownloadPath,
  };
}

export async function getBookingIcsByToken(env: Env, cancelToken: string): Promise<{ filename: string; ics: string }> {
  const row = await first<BookingRow & { title: string; location: string; mailbox_address: string; host_name: string }>(
    env.DB,
    `SELECT b.*, bt.title, bt.location, m.address AS mailbox_address, COALESCE(NULLIF(m.display_name, ''), u.name) AS host_name
       FROM bookings b
       JOIN booking_types bt ON bt.id = b.booking_type_id
       JOIN mailboxes m ON m.id = b.mailbox_id
       JOIN users u ON u.id = bt.user_id
      WHERE b.cancel_token = ?`,
    cancelToken,
  );
  if (!row) throw notFound('Booking invite not found.');
  const ics = buildIcsInvite({
    uid: row.uid,
    method: row.status === 'cancelled' ? 'CANCEL' : 'REQUEST',
    sequence: row.status === 'cancelled' ? 1 : 0,
    startAt: row.start_at,
    endAt: row.end_at,
    summary: `${row.title} — ${row.host_name} & ${row.guest_name}`,
    description: row.notes || `Scheduled via OpenInbox with ${row.host_name}`,
    location: row.location,
    organizerName: row.host_name,
    organizerEmail: row.mailbox_address,
    attendeeName: row.guest_name,
    attendeeEmail: row.guest_email,
  });
  return { filename: 'invite.ics', ics };
}

async function performCancel(env: Env, row: BookingRow & { title: string; location: string; mailbox_address: string; host_name: string; bt_timezone: string }, reason?: string): Promise<void> {
  if (row.status === 'cancelled') return;
  const now = Date.now();
  await run(
    env.DB,
    "UPDATE bookings SET status = 'cancelled', cancelled_at = ?, cancel_reason = ? WHERE id = ?",
    now,
    (reason ?? '').trim().slice(0, 500) || null,
    row.id,
  );

  const ics = buildIcsInvite({
    uid: row.uid,
    method: 'CANCEL',
    sequence: 1,
    startAt: row.start_at,
    endAt: row.end_at,
    summary: `${row.title} — ${row.host_name} & ${row.guest_name}`,
    description: reason ? `Cancelled: ${reason}` : 'This booking has been cancelled.',
    location: row.location,
    organizerName: row.host_name,
    organizerEmail: row.mailbox_address,
    attendeeName: row.guest_name,
    attendeeEmail: row.guest_email,
  });

  const friendlyTime = formatFriendlyRange(row.start_at, row.end_at, row.guest_timezone || row.bt_timezone);
  const icsAttachment = {
    filename: 'cancel.ics',
    contentType: 'text/calendar; charset=utf-8; method=CANCEL',
    content: new Uint8Array(Buffer.from(ics, 'utf8')),
  };

  await sendTransactionalEmail(env, {
    mailboxId: row.mailbox_id,
    from: { name: row.host_name, address: row.mailbox_address },
    to: [{ name: row.guest_name, address: row.guest_email }],
    cc: [{ name: row.host_name, address: row.mailbox_address }],
    subject: `Cancelled: ${row.title} (${friendlyTime})`,
    text: `The booking "${row.title}" scheduled for ${friendlyTime} has been cancelled.${reason ? `\n\nReason: ${reason}` : ''}`,
    attachments: [icsAttachment],
  });
}

export async function cancelBookingByToken(env: Env, cancelToken: string, reason?: string): Promise<void> {
  const row = await first<BookingRow & { title: string; location: string; mailbox_address: string; host_name: string; bt_timezone: string }>(
    env.DB,
    `SELECT b.*, bt.title, bt.location, bt.timezone AS bt_timezone, m.address AS mailbox_address, COALESCE(NULLIF(m.display_name, ''), u.name) AS host_name
       FROM bookings b
       JOIN booking_types bt ON bt.id = b.booking_type_id
       JOIN mailboxes m ON m.id = b.mailbox_id
       JOIN users u ON u.id = bt.user_id
      WHERE b.cancel_token = ?`,
    cancelToken,
  );
  if (!row) throw notFound('Booking not found.');
  await performCancel(env, row, reason);
}

export async function cancelBookingByHost(env: Env, user: SessionUser, bookingId: number, reason?: string): Promise<void> {
  const row = await first<BookingRow & { title: string; location: string; mailbox_address: string; host_name: string; bt_timezone: string }>(
    env.DB,
    `SELECT b.*, bt.title, bt.location, bt.timezone AS bt_timezone, m.address AS mailbox_address, COALESCE(NULLIF(m.display_name, ''), u.name) AS host_name
       FROM bookings b
       JOIN booking_types bt ON bt.id = b.booking_type_id
       JOIN mailboxes m ON m.id = b.mailbox_id
       JOIN users u ON u.id = bt.user_id
      WHERE b.id = ? AND bt.user_id = ?`,
    bookingId,
    user.id,
  );
  if (!row) throw notFound('Booking not found.');
  await performCancel(env, row, reason);
}

export interface HostBookingItem {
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

export async function listHostBookings(
  env: Env,
  user: SessionUser,
  opts: { scope?: 'upcoming' | 'past' | 'all'; limit?: number } = {},
): Promise<HostBookingItem[]> {
  const scope = opts.scope ?? 'upcoming';
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const now = Date.now();
  const where =
    scope === 'upcoming'
      ? "AND b.end_at >= ? AND b.status = 'confirmed'"
      : scope === 'past'
        ? 'AND (b.end_at < ? OR b.status = \'cancelled\')'
        : '';
  const order = scope === 'upcoming' ? 'ASC' : 'DESC';
  const params: number[] = [user.id];
  if (scope !== 'all') params.push(now);
  params.push(limit);

  const rows = await all<BookingRow & { bt_title: string; bt_slug: string; bt_location: string; bt_timezone: string }>(
    env.DB,
    `SELECT b.*, bt.title AS bt_title, bt.slug AS bt_slug, bt.location AS bt_location, bt.timezone AS bt_timezone
       FROM bookings b
       JOIN booking_types bt ON bt.id = b.booking_type_id
      WHERE bt.user_id = ? ${where}
      ORDER BY b.start_at ${order}
      LIMIT ?`,
    ...params,
  );

  return rows.map((r) => ({
    id: r.id,
    bookingTypeId: r.booking_type_id,
    bookingTypeTitle: r.bt_title,
    bookingTypeSlug: r.bt_slug,
    location: r.bt_location,
    timezone: r.bt_timezone,
    guestName: r.guest_name,
    guestEmail: r.guest_email,
    guestTimezone: r.guest_timezone,
    notes: r.notes,
    startAt: r.start_at,
    endAt: r.end_at,
    startIso: new Date(r.start_at).toISOString(),
    endIso: new Date(r.end_at).toISOString(),
    status: r.status,
    icsSent: !!r.ics_sent,
    icsDownloadUrl: `/api/public/book/ics/${r.cancel_token}`,
    cancelReason: r.cancel_reason,
    createdAt: r.created_at,
  }));
}

// Helper for AI tools: check availability for one of the user's booking types.
export async function checkHostAvailabilityForAi(
  env: Env,
  user: SessionUser,
  input: { bookingTypeId?: number; slug?: string; fromDate?: string; toDate?: string; maxSlots?: number },
): Promise<{
  bookingType: { id: number; title: string; slug: string; durationMin: number; timezone: string; location: string; publicUrl: string };
  slots: Array<{ startIso: string; endIso: string; friendly: string }>;
}> {
  const db = env.DB;
  const settings = await loadSettings(db);
  let row: BookingTypeRow | null;
  if (input.bookingTypeId) {
    row = await first<BookingTypeRow>(db, 'SELECT * FROM booking_types WHERE id = ? AND user_id = ?', input.bookingTypeId, user.id);
  } else if (input.slug) {
    row = await first<BookingTypeRow>(db, 'SELECT * FROM booking_types WHERE slug = ? AND user_id = ?', input.slug.toLowerCase().trim(), user.id);
  } else {
    row = await first<BookingTypeRow>(db, 'SELECT * FROM booking_types WHERE user_id = ? AND active = 1 ORDER BY created_at DESC LIMIT 1', user.id);
  }
  if (!row) throw notFound('No active booking type found. Create one in Scheduling first.');

  const tz = isValidTimezone(row.timezone) ? row.timezone : 'UTC';
  const today = formatDateInTz(Date.now(), tz);
  const fromDate = input.fromDate && /^\d{4}-\d{2}-\d{2}$/.test(input.fromDate) ? input.fromDate : today;
  const toDate = input.toDate && /^\d{4}-\d{2}-\d{2}$/.test(input.toDate) ? input.toDate : addDays(fromDate, 7);
  const maxSlots = Math.min(Math.max(input.maxSlots ?? 12, 1), 30);

  const slots = (await computeAvailableSlots(db, row, fromDate, toDate)).slice(0, maxSlots);
  return {
    bookingType: {
      id: row.id,
      title: row.title,
      slug: row.slug,
      durationMin: row.duration_min,
      timezone: tz,
      location: row.location,
      publicUrl: publicBookingUrl(settings.appUrl, row.slug),
    },
    slots: slots.map((s) => ({
      startIso: s.startIso,
      endIso: s.endIso,
      friendly: formatFriendlyRange(s.startAt, s.endAt, tz),
    })),
  };
}
