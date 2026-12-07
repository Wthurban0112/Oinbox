// Multi-tenant Cal.com-style Scheduling & Booking service.
// Every authenticated operation is strictly isolated by user.id and assertMailbox().
import { Buffer } from 'node:buffer';
import type { Env } from '../../worker/env';
import type { SessionUser } from '../../worker/types';
import { all, first, run } from '../../worker/db/db';
import { loadSettings } from '../../worker/db/settings';
import { accessibleMailboxes, assertMailbox } from '../../worker/auth/access';
import { randomToken } from '../../worker/lib/crypto';
import { badRequest, conflict, notFound } from '../../worker/lib/errors';
import { newId } from '../../worker/lib/ids';
import { domainOf, isValidAddress, normalizeAddress } from '../../worker/mail/address';
import { escapeHtml } from '../../worker/mail/html';
import { sendTransactionalEmail } from '../../worker/services/send';
import {
  BOOKING_LOCATION_LABELS,
  type AvailabilityDay,
  type AvailableSlot,
  type BookingConfirmation,
  type BookingEventType,
  type BookingLocationType,
  type BookingRecord,
  type PublicBookingEventInfo,
  type PublicCancelBookingInfo,
  type UserAvailability,
} from '../shared/types';
import { descriptionHtmlToPlainText } from '../shared/description';
import { renderBookingDescriptionEmailHtml, sanitizeBookingDescription } from './description';
import { buildIcsInvite } from './ics';
import {
  addDays,
  computeSlotsFromAvailability,
  formatDateInTz,
  formatFriendlyRange,
  isValidTimezone,
  parseHhMm,
  zonedMinutesToUtc,
} from './slots';

interface EventTypeRow {
  id: number;
  user_id: number;
  mailbox_id: number;
  slug: string;
  title: string;
  description: string;
  duration_minutes: number;
  location_type: BookingLocationType;
  location_value: string;
  is_active: number;
  created_at: number;
}

interface AvailabilityRow {
  id: number;
  user_id: number;
  timezone: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  is_enabled: number;
}

interface BookingRow {
  id: number;
  event_type_id: number;
  user_id: number;
  guest_name: string;
  guest_email: string;
  guest_notes: string;
  guest_timezone: string;
  start_time_utc: number;
  end_time_utc: number;
  status: 'confirmed' | 'cancelled';
  cancel_token: string;
  created_at: number;
}

export function usernameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? 'host';
  const clean = local
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || 'host';
}

export function normalizeSlug(raw: string): string {
  const slug = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (slug.length < 2) throw badRequest('Event slug must be at least 2 characters (letters, numbers, hyphens).');
  return slug;
}

function defaultAvailabilityDays(): AvailabilityDay[] {
  return [0, 1, 2, 3, 4, 5, 6].map((dow) => ({
    dayOfWeek: dow,
    startTime: '09:00',
    endTime: '17:00',
    isEnabled: dow >= 1 && dow <= 5,
  }));
}

function formatLocationDisplay(type: BookingLocationType, value: string): string {
  const trimmed = value.trim();
  if (trimmed) return trimmed;
  return BOOKING_LOCATION_LABELS[type];
}

function publicBookingPath(username: string, slug: string): string {
  return `/book/${encodeURIComponent(username)}/${encodeURIComponent(slug)}`;
}

function publicBookingUrl(appUrl: string | null, username: string, slug: string): string {
  const path = publicBookingPath(username, slug);
  const base = (appUrl ?? '').replace(/\/+$/, '');
  return base ? `${base}${path}` : path;
}

function publicCancelUrl(appUrl: string | null, cancelToken: string): string {
  const path = `/book/cancel/${encodeURIComponent(cancelToken)}`;
  const base = (appUrl ?? '').replace(/\/+$/, '');
  return base ? `${base}${path}` : path;
}

function bookingUid(bookingId: number, hostEmail: string): string {
  return `oinbox-booking-${bookingId}@${domainOf(hostEmail) || 'openinbox.local'}`;
}

async function loadUserAvailabilityInternal(db: D1Database, userId: number): Promise<{ timezone: string; days: AvailabilityDay[] }> {
  const rows = await all<AvailabilityRow>(
    db,
    'SELECT * FROM booking_availability WHERE user_id = ? ORDER BY day_of_week ASC',
    userId,
  );
  if (!rows.length) {
    return { timezone: 'UTC', days: defaultAvailabilityDays() };
  }
  const byDay = new Map(rows.map((r) => [r.day_of_week, r]));
  const timezone = isValidTimezone(rows[0].timezone) ? rows[0].timezone : 'UTC';
  const days: AvailabilityDay[] = [0, 1, 2, 3, 4, 5, 6].map((dow) => {
    const r = byDay.get(dow);
    return r
      ? { dayOfWeek: dow, startTime: r.start_time, endTime: r.end_time, isEnabled: !!r.is_enabled }
      : { dayOfWeek: dow, startTime: '09:00', endTime: '17:00', isEnabled: false };
  });
  return { timezone, days };
}

// ── Authenticated Availability CRUD ──────────────────────────────────────────────────────────

export async function getUserAvailability(env: Env, user: SessionUser): Promise<UserAvailability> {
  const { timezone, days } = await loadUserAvailabilityInternal(env.DB, user.id);
  return {
    username: usernameFromEmail(user.email),
    timezone,
    days,
  };
}

export async function saveUserAvailability(
  env: Env,
  user: SessionUser,
  input: { timezone: string; days: AvailabilityDay[] },
): Promise<UserAvailability> {
  const tz = input.timezone.trim() || 'UTC';
  if (!isValidTimezone(tz)) throw badRequest(`Invalid IANA timezone: ${tz}`);

  const dayMap = new Map<number, AvailabilityDay>();
  for (const d of input.days) {
    if (!Number.isInteger(d.dayOfWeek) || d.dayOfWeek < 0 || d.dayOfWeek > 6) {
      throw badRequest('dayOfWeek must be an integer between 0 (Sun) and 6 (Sat).');
    }
    const startMin = parseHhMm(d.startTime);
    const endMin = parseHhMm(d.endTime);
    if (d.isEnabled && endMin <= startMin) {
      throw badRequest(`End time must be after start time for day ${d.dayOfWeek}.`);
    }
    dayMap.set(d.dayOfWeek, {
      dayOfWeek: d.dayOfWeek,
      startTime: d.startTime.trim(),
      endTime: d.endTime.trim(),
      isEnabled: Boolean(d.isEnabled),
    });
  }

  const stmts: D1PreparedStatement[] = [env.DB.prepare('DELETE FROM booking_availability WHERE user_id = ?').bind(user.id)];
  for (let dow = 0; dow <= 6; dow++) {
    const d = dayMap.get(dow) ?? { dayOfWeek: dow, startTime: '09:00', endTime: '17:00', isEnabled: false };
    stmts.push(
      env.DB
        .prepare(
          `INSERT INTO booking_availability (id, user_id, timezone, day_of_week, start_time, end_time, is_enabled)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(newId(), user.id, tz, dow, d.startTime, d.endTime, d.isEnabled ? 1 : 0),
    );
  }
  await env.DB.batch(stmts);
  return getUserAvailability(env, user);
}

// ── Authenticated Event Types CRUD ───────────────────────────────────────────────────────────

export async function listEventTypes(env: Env, user: SessionUser): Promise<BookingEventType[]> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const username = usernameFromEmail(user.email);
  const rows = await all<EventTypeRow & { mailbox_address: string; host_name: string }>(
    db,
    `SELECT et.*, m.address AS mailbox_address, COALESCE(NULLIF(m.display_name, ''), u.name, u.email) AS host_name
       FROM booking_event_types et
       JOIN mailboxes m ON m.id = et.mailbox_id
       JOIN users u ON u.id = et.user_id
      WHERE et.user_id = ?
      ORDER BY et.created_at DESC`,
    user.id,
  );
  if (!rows.length) return [];

  const counts = await all<{ event_type_id: number; cnt: number }>(
    db,
    `SELECT event_type_id, COUNT(*) AS cnt
       FROM bookings
      WHERE user_id = ? AND status = 'confirmed' AND start_time_utc >= ?
      GROUP BY event_type_id`,
    user.id,
    Date.now(),
  );
  const countMap = new Map(counts.map((c) => [c.event_type_id, c.cnt]));

  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    mailboxId: r.mailbox_id,
    mailboxAddress: r.mailbox_address,
    hostName: r.host_name,
    username,
    slug: r.slug,
    title: r.title,
    description: r.description,
    durationMinutes: r.duration_minutes,
    locationType: r.location_type,
    locationValue: r.location_value,
    isActive: !!r.is_active,
    upcomingCount: countMap.get(r.id) ?? 0,
    bookingPath: publicBookingPath(username, r.slug),
    bookingUrl: publicBookingUrl(settings.appUrl, username, r.slug),
    createdAt: r.created_at,
  }));
}

export async function createEventType(
  env: Env,
  user: SessionUser,
  input: {
    mailboxId?: number;
    slug?: string;
    title: string;
    description?: string;
    durationMinutes?: number;
    locationType?: BookingLocationType;
    locationValue?: string;
    isActive?: boolean;
  },
): Promise<BookingEventType> {
  const db = env.DB;
  const access = await accessibleMailboxes(db, user);
  const mailboxId = input.mailboxId ?? access.find((a) => a.canSend)?.mailboxId ?? access[0]?.mailboxId;
  if (!mailboxId) throw badRequest('You need at least one mailbox before creating an event type.');
  await assertMailbox(db, user, mailboxId);

  const title = input.title.trim().slice(0, 120);
  if (!title) throw badRequest('Event title is required.');
  const slug = normalizeSlug(input.slug?.trim() || title);

  const dup = await first(db, 'SELECT 1 FROM booking_event_types WHERE user_id = ? AND slug = ?', user.id, slug);
  if (dup) throw conflict(`You already have an event type with slug "${slug}".`);

  const durationMinutes = Math.min(Math.max(Number(input.durationMinutes) || 30, 5), 480);
  const locationType: BookingLocationType =
    input.locationType === 'phone' || input.locationType === 'in_person' ? input.locationType : 'custom_link';
  const cleanDescription = await sanitizeBookingDescription(input.description);
  const id = newId();
  const now = Date.now();

  await run(
    db,
    `INSERT INTO booking_event_types
      (id, user_id, mailbox_id, slug, title, description, duration_minutes, location_type, location_value, is_active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    user.id,
    mailboxId,
    slug,
    title,
    cleanDescription,
    durationMinutes,
    locationType,
    (input.locationValue ?? '').trim().slice(0, 500),
    input.isActive === false ? 0 : 1,
    now,
  );

  // Seed default availability rows if this user has none yet.
  const hasAvail = await first(db, 'SELECT 1 FROM booking_availability WHERE user_id = ? LIMIT 1', user.id);
  if (!hasAvail) {
    await saveUserAvailability(env, user, { timezone: 'UTC', days: defaultAvailabilityDays() });
  }

  const list = await listEventTypes(env, user);
  const created = list.find((e) => e.id === id);
  if (!created) throw notFound('Event type not found.');
  return created;
}

export async function updateEventType(
  env: Env,
  user: SessionUser,
  id: number,
  patch: {
    mailboxId?: number;
    slug?: string;
    title?: string;
    description?: string;
    durationMinutes?: number;
    locationType?: BookingLocationType;
    locationValue?: string;
    isActive?: boolean;
  },
): Promise<BookingEventType> {
  const db = env.DB;
  const existing = await first<EventTypeRow>(db, 'SELECT * FROM booking_event_types WHERE id = ? AND user_id = ?', id, user.id);
  if (!existing) throw notFound('Event type not found.');

  let mailboxId = existing.mailbox_id;
  if (patch.mailboxId !== undefined) {
    await assertMailbox(db, user, patch.mailboxId);
    mailboxId = patch.mailboxId;
  }

  let slug = existing.slug;
  if (patch.slug !== undefined) {
    slug = normalizeSlug(patch.slug);
    if (slug !== existing.slug) {
      const taken = await first(db, 'SELECT 1 FROM booking_event_types WHERE user_id = ? AND slug = ? AND id != ?', user.id, slug, id);
      if (taken) throw conflict(`You already have an event type with slug "${slug}".`);
    }
  }

  const title = patch.title !== undefined ? patch.title.trim().slice(0, 120) : existing.title;
  if (!title) throw badRequest('Event title is required.');

  const locationType: BookingLocationType =
    patch.locationType === 'custom_link' || patch.locationType === 'phone' || patch.locationType === 'in_person'
      ? patch.locationType
      : existing.location_type;
  const cleanDescription = patch.description !== undefined ? await sanitizeBookingDescription(patch.description) : existing.description;

  await run(
    db,
    `UPDATE booking_event_types
        SET mailbox_id = ?, slug = ?, title = ?, description = ?, duration_minutes = ?,
            location_type = ?, location_value = ?, is_active = ?
      WHERE id = ? AND user_id = ?`,
    mailboxId,
    slug,
    title,
    cleanDescription,
    patch.durationMinutes !== undefined ? Math.min(Math.max(Number(patch.durationMinutes) || 30, 5), 480) : existing.duration_minutes,
    locationType,
    patch.locationValue !== undefined ? patch.locationValue.trim().slice(0, 500) : existing.location_value,
    patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existing.is_active,
    id,
    user.id,
  );

  const list = await listEventTypes(env, user);
  const updated = list.find((e) => e.id === id);
  if (!updated) throw notFound('Event type not found.');
  return updated;
}

export async function deleteEventType(env: Env, user: SessionUser, id: number): Promise<void> {
  const res = await run(env.DB, 'DELETE FROM booking_event_types WHERE id = ? AND user_id = ?', id, user.id);
  if (!res.meta.changes) throw notFound('Event type not found.');
}

// ── Public Event Lookup & Slot Calculation (/book/:username/:slug) ───────────────────────────

interface ResolvedPublicEvent extends EventTypeRow {
  mailbox_address: string;
  host_name: string;
  user_email: string;
}

async function resolvePublicEvent(db: D1Database, username: string, slug: string): Promise<ResolvedPublicEvent> {
  const targetUser = username.toLowerCase().trim();
  const targetSlug = slug.toLowerCase().trim();
  const candidates = await all<ResolvedPublicEvent>(
    db,
    `SELECT et.*, m.address AS mailbox_address, COALESCE(NULLIF(m.display_name, ''), u.name, u.email) AS host_name, u.email AS user_email
       FROM booking_event_types et
       JOIN mailboxes m ON m.id = et.mailbox_id
       JOIN users u ON u.id = et.user_id
      WHERE et.slug = ? AND et.is_active = 1 AND u.status = 'active'`,
    targetSlug,
  );
  const match = candidates.find((c) => usernameFromEmail(c.user_email) === targetUser);
  if (!match) throw notFound('Booking page not found.');
  return match;
}

export async function getPublicEventType(env: Env, username: string, slug: string): Promise<PublicBookingEventInfo> {
  const settings = await loadSettings(env.DB);
  const ev = await resolvePublicEvent(env.DB, username, slug);
  const avail = await loadUserAvailabilityInternal(env.DB, ev.user_id);
  return {
    id: ev.id,
    username: usernameFromEmail(ev.user_email),
    slug: ev.slug,
    title: ev.title,
    description: ev.description,
    durationMinutes: ev.duration_minutes,
    locationType: ev.location_type,
    locationValue: ev.location_value,
    hostName: ev.host_name,
    hostEmail: ev.mailbox_address,
    hostTimezone: avail.timezone,
    enabledDays: avail.days.filter((d) => d.isEnabled).map((d) => d.dayOfWeek),
    instanceName: settings.instanceName,
  };
}

async function computeOpenSlotsForEvent(
  db: D1Database,
  ev: EventTypeRow,
  fromDate: string,
  toDate: string,
  minNoticeMinutes = 15,
): Promise<{ timezone: string; slots: AvailableSlot[] }> {
  const avail = await loadUserAvailabilityInternal(db, ev.user_id);
  const windowStartUtc = zonedMinutesToUtc(fromDate, 0, avail.timezone) - 24 * 60 * 60 * 1000;
  const windowEndUtc = zonedMinutesToUtc(toDate, 1440, avail.timezone) + 24 * 60 * 60 * 1000;

  const busy = await all<{ start_time_utc: number; end_time_utc: number }>(
    db,
    `SELECT start_time_utc, end_time_utc
       FROM bookings
      WHERE user_id = ? AND status = 'confirmed' AND end_time_utc > ? AND start_time_utc < ?`,
    ev.user_id,
    windowStartUtc,
    windowEndUtc,
  );

  const slots = computeSlotsFromAvailability({
    timezone: avail.timezone,
    days: avail.days,
    durationMinutes: ev.duration_minutes,
    busyIntervals: busy.map((b) => ({ start: b.start_time_utc, end: b.end_time_utc })),
    fromDate,
    toDate,
    minNoticeMinutes,
  });
  return { timezone: avail.timezone, slots };
}

export async function getPublicSlots(
  env: Env,
  username: string,
  slug: string,
  fromDate: string,
  toDate: string,
): Promise<AvailableSlot[]> {
  const ev = await resolvePublicEvent(env.DB, username, slug);
  const { slots } = await computeOpenSlotsForEvent(env.DB, ev, fromDate, toDate);
  return slots;
}

// ── Booking Creation, .ics Email Delivery & Cancellation ─────────────────────────────────────

export async function createPublicBooking(
  env: Env,
  username: string,
  slug: string,
  input: {
    startIso: string;
    guestName: string;
    guestEmail: string;
    guestTimezone?: string;
    guestNotes?: string;
  },
): Promise<BookingConfirmation> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const ev = await resolvePublicEvent(db, username, slug);

  const guestName = input.guestName.trim().slice(0, 120);
  const guestEmail = normalizeAddress(input.guestEmail);
  if (!guestName) throw badRequest('Please enter your name.');
  if (!isValidAddress(guestEmail)) throw badRequest('Please enter a valid email address.');

  const startTimeUtc = Date.parse(input.startIso);
  if (!Number.isFinite(startTimeUtc)) throw badRequest('Invalid start time.');

  const avail = await loadUserAvailabilityInternal(db, ev.user_id);
  const hostTz = avail.timezone;
  const guestTz = input.guestTimezone && isValidTimezone(input.guestTimezone) ? input.guestTimezone : hostTz;
  const slotDate = formatDateInTz(startTimeUtc, hostTz);

  const { slots } = await computeOpenSlotsForEvent(db, ev, slotDate, slotDate, 0);
  const matched = slots.find((s) => s.startTimeUtc === startTimeUtc);
  if (!matched) throw conflict('That time slot is no longer available. Please choose another time.');

  const id = newId();
  const cancelToken = randomToken(24);
  const guestNotes = (input.guestNotes ?? '').trim().slice(0, 2000);
  const now = Date.now();

  await run(
    db,
    `INSERT INTO bookings
      (id, event_type_id, user_id, guest_name, guest_email, guest_notes, guest_timezone, start_time_utc, end_time_utc, status, cancel_token, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`,
    id,
    ev.id,
    ev.user_id,
    guestName,
    guestEmail,
    guestNotes,
    guestTz,
    matched.startTimeUtc,
    matched.endTimeUtc,
    cancelToken,
    now,
  );

  const locationDisplay = formatLocationDisplay(ev.location_type, ev.location_value);
  const cancelUrl = publicCancelUrl(settings.appUrl, cancelToken);
  const friendlyGuest = formatFriendlyRange(matched.startTimeUtc, matched.endTimeUtc, guestTz);
  const friendlyHost = formatFriendlyRange(matched.startTimeUtc, matched.endTimeUtc, hostTz);
  const eventDescriptionPlain = descriptionHtmlToPlainText(ev.description);
  const eventDescriptionEmailHtml = await renderBookingDescriptionEmailHtml(ev.description);

  const ics = buildIcsInvite({
    uid: bookingUid(id, ev.mailbox_address),
    method: 'REQUEST',
    sequence: 0,
    startTimeUtc: matched.startTimeUtc,
    endTimeUtc: matched.endTimeUtc,
    summary: `${ev.title} (${ev.host_name} & ${guestName})`,
    description: [
      `Event: ${ev.title}`,
      eventDescriptionPlain ? `\n${eventDescriptionPlain}\n` : '',
      `Host: ${ev.host_name} <${ev.mailbox_address}>`,
      `Guest: ${guestName} <${guestEmail}>`,
      `Location: ${locationDisplay}`,
      guestNotes ? `Notes: ${guestNotes}` : '',
      `Cancel booking: ${cancelUrl}`,
    ]
      .filter(Boolean)
      .join('\n'),
    location: locationDisplay,
    organizerName: ev.host_name,
    organizerEmail: ev.mailbox_address,
    attendeeName: guestName,
    attendeeEmail: guestEmail,
  });

  const icsAttachment = {
    filename: 'invite.ics',
    contentType: 'text/calendar; charset=utf-8; method=REQUEST',
    content: new Uint8Array(Buffer.from(ics, 'utf8')),
  };

  const guestText = [
    `Hi ${guestName},`,
    '',
    `Your booking for "${ev.title}" with ${ev.host_name} is confirmed.`,
    eventDescriptionPlain ? `\n${eventDescriptionPlain}` : '',
    '',
    `When: ${friendlyGuest}`,
    `Where: ${locationDisplay}`,
    guestNotes ? `Notes: ${guestNotes}` : '',
    '',
    'A calendar invite (invite.ics) is attached to this email.',
    `Need to cancel? ${cancelUrl}`,
  ]
    .filter((line, i, arr) => line !== '' || arr[i - 1] !== '')
    .join('\n');

  const guestHtml = `<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.55;color:#111">
    <p>Hi ${escapeHtml(guestName)},</p>
    <p>Your booking for <strong>${escapeHtml(ev.title)}</strong> with ${escapeHtml(ev.host_name)} is confirmed.</p>
    ${eventDescriptionEmailHtml ? `<div style="margin:12px 0;padding:12px 14px;border-radius:8px;background:#f8f9fb;border:1px solid #e5e7eb;color:#374151;font-size:14px;line-height:1.55">${eventDescriptionEmailHtml}</div>` : ''}
    <p><strong>When:</strong> ${escapeHtml(friendlyGuest)}<br/><strong>Where:</strong> ${escapeHtml(locationDisplay)}${guestNotes ? `<br/><strong>Notes:</strong> ${escapeHtml(guestNotes)}` : ''}</p>
    <p>A calendar invite (<code>invite.ics</code>) is attached to this email.</p>
    <p style="font-size:12px;color:#555">Need to cancel? <a href="${escapeHtml(cancelUrl)}" style="color:#4f46e5;text-decoration:underline">${escapeHtml(cancelUrl)}</a></p>
  </div>`;

  const hostText = [
    `New booking confirmed: ${ev.title}`,
    '',
    `Guest: ${guestName} <${guestEmail}>`,
    `When: ${friendlyHost}`,
    `Where: ${locationDisplay}`,
    eventDescriptionPlain ? `Event details:\n${eventDescriptionPlain}` : '',
    guestNotes ? `Notes: ${guestNotes}` : '',
    `Cancel link: ${cancelUrl}`,
  ]
    .filter(Boolean)
    .join('\n');

  const [guestSend] = await Promise.all([
    sendTransactionalEmail(env, {
      mailboxId: ev.mailbox_id,
      from: { name: ev.host_name, address: ev.mailbox_address },
      to: [{ name: guestName, address: guestEmail }],
      subject: `Confirmed: ${ev.title} (${friendlyGuest})`,
      text: guestText,
      html: guestHtml,
      attachments: [icsAttachment],
    }),
    sendTransactionalEmail(env, {
      mailboxId: ev.mailbox_id,
      from: { name: ev.host_name, address: ev.mailbox_address },
      to: [{ name: ev.host_name, address: ev.mailbox_address }],
      subject: `New Booking: ${ev.title} with ${guestName}`,
      text: hostText,
      attachments: [icsAttachment],
    }),
  ]);

  return {
    id,
    eventTypeTitle: ev.title,
    hostName: ev.host_name,
    hostEmail: ev.mailbox_address,
    guestName,
    guestEmail,
    guestTimezone: guestTz,
    guestNotes,
    locationType: ev.location_type,
    locationValue: ev.location_value,
    startTimeUtc: matched.startTimeUtc,
    endTimeUtc: matched.endTimeUtc,
    startIso: matched.startIso,
    endIso: matched.endIso,
    status: 'confirmed',
    cancelToken,
    cancelUrl,
    icsDownloadUrl: `/api/public/book/ics/${cancelToken}`,
    emailSent: guestSend.sent,
  };
}

interface JoinedBookingRow extends BookingRow {
  et_title: string;
  et_slug: string;
  et_description: string;
  et_duration: number;
  et_location_type: BookingLocationType;
  et_location_value: string;
  mailbox_id: number;
  mailbox_address: string;
  host_name: string;
}

async function loadBookingWithHostByToken(db: D1Database, cancelToken: string): Promise<JoinedBookingRow | null> {
  return first<JoinedBookingRow>(
    db,
    `SELECT b.*, et.title AS et_title, et.slug AS et_slug, et.description AS et_description, et.duration_minutes AS et_duration,
            et.location_type AS et_location_type, et.location_value AS et_location_value,
            et.mailbox_id AS mailbox_id, m.address AS mailbox_address,
            COALESCE(NULLIF(m.display_name, ''), u.name, u.email) AS host_name
       FROM bookings b
       JOIN booking_event_types et ON et.id = b.event_type_id
       JOIN mailboxes m ON m.id = et.mailbox_id
       JOIN users u ON u.id = b.user_id
      WHERE b.cancel_token = ?`,
    cancelToken,
  );
}

export async function getPublicBookingByCancelToken(env: Env, cancelToken: string): Promise<PublicCancelBookingInfo> {
  const settings = await loadSettings(env.DB);
  const row = await loadBookingWithHostByToken(env.DB, cancelToken);
  if (!row) throw notFound('Booking not found.');
  return {
    id: row.id,
    eventTypeTitle: row.et_title,
    hostName: row.host_name,
    guestName: row.guest_name,
    guestEmail: row.guest_email,
    guestTimezone: row.guest_timezone,
    locationType: row.et_location_type,
    locationValue: row.et_location_value,
    startTimeUtc: row.start_time_utc,
    endTimeUtc: row.end_time_utc,
    status: row.status,
    instanceName: settings.instanceName,
  };
}

export async function getBookingIcsByCancelToken(env: Env, cancelToken: string): Promise<{ filename: string; ics: string }> {
  const row = await loadBookingWithHostByToken(env.DB, cancelToken);
  if (!row) throw notFound('Booking invite not found.');
  const eventDescriptionPlain = descriptionHtmlToPlainText(row.et_description);
  const icsDescription = [
    eventDescriptionPlain,
    row.guest_notes ? `Notes: ${row.guest_notes}` : '',
  ]
    .filter(Boolean)
    .join('\n\n') || `Scheduled via OpenInbox with ${row.host_name}`;
  const ics = buildIcsInvite({
    uid: bookingUid(row.id, row.mailbox_address),
    method: row.status === 'cancelled' ? 'CANCEL' : 'REQUEST',
    sequence: row.status === 'cancelled' ? 1 : 0,
    startTimeUtc: row.start_time_utc,
    endTimeUtc: row.end_time_utc,
    summary: `${row.et_title} (${row.host_name} & ${row.guest_name})`,
    description: icsDescription,
    location: formatLocationDisplay(row.et_location_type, row.et_location_value),
    organizerName: row.host_name,
    organizerEmail: row.mailbox_address,
    attendeeName: row.guest_name,
    attendeeEmail: row.guest_email,
  });
  return { filename: 'invite.ics', ics };
}

async function executeCancel(env: Env, row: JoinedBookingRow, reason?: string): Promise<void> {
  if (row.status === 'cancelled') return;
  await run(env.DB, "UPDATE bookings SET status = 'cancelled' WHERE id = ?", row.id);

  const locationDisplay = formatLocationDisplay(row.et_location_type, row.et_location_value);
  const friendlyTime = formatFriendlyRange(row.start_time_utc, row.end_time_utc, row.guest_timezone || 'UTC');
  const ics = buildIcsInvite({
    uid: bookingUid(row.id, row.mailbox_address),
    method: 'CANCEL',
    sequence: 1,
    startTimeUtc: row.start_time_utc,
    endTimeUtc: row.end_time_utc,
    summary: `${row.et_title} (${row.host_name} & ${row.guest_name})`,
    description: reason?.trim() ? `Cancelled: ${reason.trim()}` : 'This booking has been cancelled.',
    location: locationDisplay,
    organizerName: row.host_name,
    organizerEmail: row.mailbox_address,
    attendeeName: row.guest_name,
    attendeeEmail: row.guest_email,
  });

  const icsAttachment = {
    filename: 'cancel.ics',
    contentType: 'text/calendar; charset=utf-8; method=CANCEL',
    content: new Uint8Array(Buffer.from(ics, 'utf8')),
  };

  const text = `The booking "${row.et_title}" scheduled for ${friendlyTime} has been cancelled.${reason?.trim() ? `\n\nReason: ${reason.trim()}` : ''}`;
  await Promise.all([
    sendTransactionalEmail(env, {
      mailboxId: row.mailbox_id,
      from: { name: row.host_name, address: row.mailbox_address },
      to: [{ name: row.guest_name, address: row.guest_email }],
      subject: `Cancelled: ${row.et_title} (${friendlyTime})`,
      text,
      attachments: [icsAttachment],
    }),
    sendTransactionalEmail(env, {
      mailboxId: row.mailbox_id,
      from: { name: row.host_name, address: row.mailbox_address },
      to: [{ name: row.host_name, address: row.mailbox_address }],
      subject: `Cancelled: ${row.et_title} with ${row.guest_name}`,
      text,
      attachments: [icsAttachment],
    }),
  ]);
}

export async function cancelBookingByToken(env: Env, cancelToken: string, reason?: string): Promise<void> {
  const row = await loadBookingWithHostByToken(env.DB, cancelToken);
  if (!row) throw notFound('Booking not found.');
  await executeCancel(env, row, reason);
}

export async function cancelBookingByHost(env: Env, user: SessionUser, bookingId: number, reason?: string): Promise<void> {
  const row = await first<JoinedBookingRow>(
    env.DB,
    `SELECT b.*, et.title AS et_title, et.slug AS et_slug, et.duration_minutes AS et_duration,
            et.location_type AS et_location_type, et.location_value AS et_location_value,
            et.mailbox_id AS mailbox_id, m.address AS mailbox_address,
            COALESCE(NULLIF(m.display_name, ''), u.name, u.email) AS host_name
       FROM bookings b
       JOIN booking_event_types et ON et.id = b.event_type_id
       JOIN mailboxes m ON m.id = et.mailbox_id
       JOIN users u ON u.id = b.user_id
      WHERE b.id = ? AND b.user_id = ?`,
    bookingId,
    user.id,
  );
  if (!row) throw notFound('Booking not found.');
  await executeCancel(env, row, reason);
}

// ── Host Bookings List ───────────────────────────────────────────────────────────────────────

export async function listHostBookings(
  env: Env,
  user: SessionUser,
  opts: { scope?: 'upcoming' | 'past' | 'all'; limit?: number } = {},
): Promise<BookingRecord[]> {
  const scope = opts.scope ?? 'upcoming';
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const avail = await loadUserAvailabilityInternal(env.DB, user.id);
  const now = Date.now();
  const where =
    scope === 'upcoming'
      ? "AND b.end_time_utc >= ? AND b.status = 'confirmed'"
      : scope === 'past'
        ? "AND (b.end_time_utc < ? OR b.status = 'cancelled')"
        : '';
  const order = scope === 'upcoming' ? 'ASC' : 'DESC';
  const params: number[] = [user.id];
  if (scope !== 'all') params.push(now);
  params.push(limit);

  const rows = await all<
    BookingRow & {
      et_title: string;
      et_slug: string;
      et_duration: number;
      et_location_type: BookingLocationType;
      et_location_value: string;
    }
  >(
    env.DB,
    `SELECT b.*, et.title AS et_title, et.slug AS et_slug, et.duration_minutes AS et_duration,
            et.location_type AS et_location_type, et.location_value AS et_location_value
       FROM bookings b
       JOIN booking_event_types et ON et.id = b.event_type_id
      WHERE b.user_id = ? ${where}
      ORDER BY b.start_time_utc ${order}
      LIMIT ?`,
    ...params,
  );

  return rows.map((r) => ({
    id: r.id,
    eventTypeId: r.event_type_id,
    eventTypeTitle: r.et_title,
    eventTypeSlug: r.et_slug,
    locationType: r.et_location_type,
    locationValue: r.et_location_value,
    durationMinutes: r.et_duration,
    hostTimezone: avail.timezone,
    guestName: r.guest_name,
    guestEmail: r.guest_email,
    guestNotes: r.guest_notes,
    guestTimezone: r.guest_timezone,
    startTimeUtc: r.start_time_utc,
    endTimeUtc: r.end_time_utc,
    startIso: new Date(r.start_time_utc).toISOString(),
    endIso: new Date(r.end_time_utc).toISOString(),
    status: r.status,
    cancelToken: r.cancel_token,
    cancelPath: `/book/cancel/${r.cancel_token}`,
    icsDownloadUrl: `/api/public/book/ics/${r.cancel_token}`,
    createdAt: r.created_at,
  }));
}

// ── AI Assistant Helpers (strictly scoped to logged-in user_id) ──────────────────────────────

export async function getUpcomingBookingsForAi(env: Env, user: SessionUser, limit = 10) {
  const bookings = await listHostBookings(env, user, { scope: 'upcoming', limit: Math.min(Math.max(limit, 1), 25) });
  return {
    count: bookings.length,
    bookings: bookings.map((b) => ({
      id: b.id,
      eventTypeTitle: b.eventTypeTitle,
      guestName: b.guestName,
      guestEmail: b.guestEmail,
      guestNotes: b.guestNotes,
      location: formatLocationDisplay(b.locationType, b.locationValue),
      startIso: b.startIso,
      endIso: b.endIso,
      friendlyTime: formatFriendlyRange(b.startTimeUtc, b.endTimeUtc, b.hostTimezone),
      status: b.status,
    })),
  };
}

export async function getBookingLinksForAi(
  env: Env,
  user: SessionUser,
  opts: { slug?: string; includeNextSlots?: boolean; maxSlotsPerType?: number } = {},
) {
  const avail = await loadUserAvailabilityInternal(env.DB, user.id);
  const allTypes = await listEventTypes(env, user);
  const activeTypes = allTypes.filter((t) => t.isActive && (!opts.slug || t.slug === opts.slug.toLowerCase().trim()));
  const includeSlots = opts.includeNextSlots !== false;
  const maxSlots = Math.min(Math.max(opts.maxSlotsPerType ?? 6, 1), 15);
  const today = formatDateInTz(Date.now(), avail.timezone);
  const endDate = addDays(today, 7);

  const results = [];
  for (const et of activeTypes) {
    let nextAvailableSlots: Array<{ startIso: string; endIso: string; friendly: string }> = [];
    if (includeSlots) {
      const row = await first<EventTypeRow>(env.DB, 'SELECT * FROM booking_event_types WHERE id = ? AND user_id = ?', et.id, user.id);
      if (row) {
        const { slots } = await computeOpenSlotsForEvent(env.DB, row, today, endDate);
        nextAvailableSlots = slots.slice(0, maxSlots).map((s) => ({
          startIso: s.startIso,
          endIso: s.endIso,
          friendly: formatFriendlyRange(s.startTimeUtc, s.endTimeUtc, avail.timezone),
        }));
      }
    }
    results.push({
      id: et.id,
      title: et.title,
      slug: et.slug,
      durationMinutes: et.durationMinutes,
      location: formatLocationDisplay(et.locationType, et.locationValue),
      mailboxAddress: et.mailboxAddress,
      bookingPath: et.bookingPath,
      bookingUrl: et.bookingUrl,
      nextAvailableSlots,
    });
  }

  return {
    username: usernameFromEmail(user.email),
    timezone: avail.timezone,
    weeklyHours: avail.days
      .filter((d) => d.isEnabled)
      .map((d) => ({ dayOfWeek: d.dayOfWeek, startTime: d.startTime, endTime: d.endTime })),
    count: results.length,
    eventTypes: results,
  };
}
