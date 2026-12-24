// Multi-tenant Cal.com-style Scheduling & Booking service.
// Every authenticated operation is strictly isolated by user.id and assertMailbox().
import { Buffer } from 'node:buffer';
import type { Env } from '../../worker/env';
import type { SessionUser } from '../../worker/types';
import { all, first, placeholders, run } from '../../worker/db/db';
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
  DEFAULT_COMPANY_SENDER_PREFIX,
  formatCompanyDisplayName,
  MAX_BOOKING_EVENT_ATTACHMENTS,
  MAX_BOOKING_EVENT_ATTACHMENTS_BYTES,
  type AvailabilityDay,
  type AvailabilityInterval,
  type AvailableSlot,
  type BookingConfirmation,
  type BookingEventAttachment,
  type BookingEventType,
  type BookingLocationType,
  type BookingRecord,
  type BookingSenderMode,
  type PublicBookingDirectory,
  type PublicBookingEventInfo,
  type PublicCancelBookingInfo,
  type UserAvailability,
} from '../shared/types';
import { formatPersonalGreeting, parseNamedRecipientString, type NamedRecipientInput } from '../shared/recipients';
import { descriptionHtmlToPlainText } from '../shared/description';
import { resolveEffectiveTrackingScript, validateAndNormalizeTrackingScript } from '../shared/tracking';
import { logActivity } from '../../activity/logger';
import { renderBrandedEmailHeaderHtml, resolveDomainBrandForMailbox } from '../../branding/service';
import { saveNewRecipientsToCrm } from '../../crm/service';
import { createBookingLinkedSignatureRequest } from '../../esign/worker/service';
import { renderBookingDescriptionEmailHtml, sanitizeBookingDescription } from './description';
import { ensureBookingsSubdomain } from './cloudflare';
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
import {
  deleteBookingAttachmentFile,
  getBookingAttachmentFile,
  putBookingAttachmentFile,
  sanitizeAttachmentFilename,
  validateBookingAttachmentType,
} from './storage';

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
  sender_mode?: BookingSenderMode | null;
  company_sender_prefix?: string | null;
  attachments_json?: string;
  linked_signature_template_id?: string | null;
  tracking_script?: string | null;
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
  intervals_json?: string | null;
  buffer_minutes?: number | null;
}

const DIRECT_INVITE_SENTINEL_SLUG = '__direct-invites__';

interface BookingRow {
  id: number;
  event_type_id: number | null;
  user_id: number;
  mailbox_id?: number | null;
  custom_title?: string | null;
  custom_location?: string | null;
  custom_duration_minutes?: number | null;
  guest_name: string;
  guest_email: string;
  guest_notes: string;
  guest_timezone: string;
  additional_guests?: string | null;
  sender_mode?: BookingSenderMode | null;
  company_sender_prefix?: string | null;
  start_time_utc: number;
  end_time_utc: number;
  status: 'confirmed' | 'cancelled';
  cancel_token: string;
  created_at: number;
}

function normalizeSenderMode(raw: string | null | undefined): BookingSenderMode {
  return raw === 'company' ? 'company' : 'user';
}

function sanitizeCompanySenderPrefix(raw: string | null | undefined): string {
  const cleaned = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/@.*$/, '')
    .replace(/[^a-z0-9._+-]/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64);
  return cleaned || DEFAULT_COMPANY_SENDER_PREFIX;
}

const GENERIC_ACCOUNT_NAMES = new Set(['master', 'admin', 'root', 'owner', 'system']);

function formatHostBodyName(
  mailboxDisplayName: string | null | undefined,
  userName: string | null | undefined,
  mailboxAddress: string,
): string {
  // 1st priority: specific mailbox's display_name (e.g., "Frank Powell")
  const mbTrim = (mailboxDisplayName ?? '').trim();
  if (mbTrim && !mbTrim.includes('@')) return mbTrim;

  // 2nd priority: parent user's name (ignoring generic admin defaults like "master" when mailbox local-part exists)
  const local = mailboxAddress.split('@')[0]?.trim() || '';
  const userTrim = (userName ?? '').trim();
  if (userTrim && !userTrim.includes('@')) {
    if (!GENERIC_ACCOUNT_NAMES.has(userTrim.toLowerCase()) || !local) {
      return userTrim;
    }
  }

  // 3rd priority: mailbox email local-part
  return local || mailboxAddress;
}

interface ResolvedBookingSender {
  senderMode: BookingSenderMode;
  companySenderPrefix: string;
  from: { name: string; address: string };
  replyTo: { name: string; address: string } | null;
  organizerName: string;
  organizerEmail: string;
  includeHostAsAttendee: boolean;
}

function resolveBookingSenderIdentity(opts: {
  senderMode?: string | null;
  companySenderPrefix?: string | null;
  hostName: string;
  mailboxAddress: string;
  mailboxBrandLabel?: string | null;
  brandCompanyName?: string | null;
  brandHasCustomBrand?: boolean;
}): ResolvedBookingSender {
  const mode = normalizeSenderMode(opts.senderMode);
  const prefix = sanitizeCompanySenderPrefix(opts.companySenderPrefix);
  const domain = domainOf(opts.mailboxAddress);
  if (mode === 'company' && domain) {
    const companyAddress = `${prefix}@${domain}`;
    const explicitBrand = (opts.mailboxBrandLabel ?? '').trim();
    const rawBrandCompany = opts.brandHasCustomBrand ? (opts.brandCompanyName ?? '').trim() : '';
    const customBrandCompany = rawBrandCompany && rawBrandCompany.toLowerCase() !== domain.toLowerCase() ? rawBrandCompany : '';
    const displayName = formatCompanyDisplayName(explicitBrand || customBrandCompany, domain);
    return {
      senderMode: 'company',
      companySenderPrefix: prefix,
      from: { name: displayName, address: companyAddress },
      replyTo: { name: opts.hostName, address: opts.mailboxAddress },
      organizerName: displayName,
      organizerEmail: companyAddress,
      includeHostAsAttendee: true,
    };
  }
  return {
    senderMode: 'user',
    companySenderPrefix: prefix,
    from: { name: opts.hostName, address: opts.mailboxAddress },
    replyTo: null,
    organizerName: opts.hostName,
    organizerEmail: opts.mailboxAddress,
    includeHostAsAttendee: false,
  };
}

function parseAdditionalGuestsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of arr) {
      if (typeof item !== 'string') continue;
      const addr = normalizeAddress(item);
      if (!addr || !isValidAddress(addr) || seen.has(addr)) continue;
      seen.add(addr);
      out.push(addr);
    }
    return out;
  } catch {
    return [];
  }
}

type RecipientInput = string | NamedRecipientInput;

function parseNamedRecipientsStrict(inputs: RecipientInput[], max = 10): Array<{ email: string; name: string }> {
  const byEmail = new Map<string, { email: string; name: string }>();
  for (const entry of inputs) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const parsed = parseNamedRecipientString(trimmed);
      if (!parsed.length) throw badRequest(`Invalid guest email address: "${trimmed}"`);
      for (const item of parsed) {
        const addr = normalizeAddress(item.email);
        if (!isValidAddress(addr)) throw badRequest(`Invalid guest email address: "${item.email}"`);
        const cleanName = (item.name ?? '').trim().slice(0, 120);
        const existing = byEmail.get(addr);
        if (!existing) {
          byEmail.set(addr, { email: addr, name: cleanName });
          if (byEmail.size > max) throw badRequest(`You can include at most ${max} guest email addresses.`);
        } else if (!existing.name && cleanName) {
          existing.name = cleanName;
        }
      }
      continue;
    }

    const addr = normalizeAddress(entry.email ?? '');
    if (!isValidAddress(addr)) throw badRequest(`Invalid guest email address: "${entry.email ?? ''}"`);
    const cleanName = (entry.name ?? '').trim().slice(0, 120);
    const existing = byEmail.get(addr);
    if (!existing) {
      byEmail.set(addr, { email: addr, name: cleanName });
      if (byEmail.size > max) throw badRequest(`You can include at most ${max} guest email addresses.`);
    } else if (!existing.name && cleanName) {
      existing.name = cleanName;
    }
  }
  return [...byEmail.values()];
}

async function lookupCrmFullNames(db: D1Database, userId: number, emails: string[]): Promise<Map<string, string>> {
  const normalized = [...new Set(emails.map((e) => normalizeAddress(e)).filter((e) => isValidAddress(e)))];
  const out = new Map<string, string>();
  if (!normalized.length) return out;
  const rows = await all<{ email: string; full_name: string | null }>(
    db,
    `SELECT LOWER(email) AS email, full_name
       FROM crm_contacts
      WHERE user_id = ? AND LOWER(email) IN (${placeholders(normalized.length)})`,
    String(userId),
    ...normalized,
  ).catch(() => []);
  for (const row of rows) {
    const clean = (row.full_name ?? '').trim();
    if (clean) out.set(row.email.toLowerCase(), clean);
  }
  return out;
}

export async function lookupCrmContactNameForUser(
  db: D1Database,
  userId: number,
  email: string,
): Promise<string | null> {
  const addr = normalizeAddress(email);
  if (!isValidAddress(addr)) return null;
  const map = await lookupCrmFullNames(db, userId, [addr]);
  return map.get(addr) ?? null;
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

async function loadExplicitPublicBaseUrls(db: D1Database, mailboxIds: number[]): Promise<Map<number, string>> {
  const uniqueIds = [...new Set(mailboxIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  const out = new Map<number, string>();
  if (!uniqueIds.length) return out;
  const qs = uniqueIds.map(() => '?').join(',');
  const rows = await all<{ mailbox_id: number; public_base_url: string | null }>(
    db,
    `SELECT m.id AS mailbox_id, db.public_base_url
       FROM mailboxes m
       LEFT JOIN domain_branding db ON db.domain_id = m.domain_id
      WHERE m.id IN (${qs})`,
    ...uniqueIds,
  ).catch(() => []);
  for (const r of rows) {
    if (r.public_base_url?.trim()) out.set(r.mailbox_id, r.public_base_url.trim().replace(/\/+$/, ''));
  }
  return out;
}

function formatEventBookingUrl(params: {
  explicitBaseUrl: string;
  bookingsHostname?: string | null;
  fallbackAppUrl: string | null;
  username: string;
  slug: string;
}): string {
  const cleanSlug = encodeURIComponent(params.slug);
  const explicit = params.explicitBaseUrl.trim().replace(/\/+$/, '');
  if (explicit) {
    if (/^https?:\/\/bookings\./i.test(explicit)) {
      return `${explicit}/${cleanSlug}`;
    }
    return `${explicit}${publicBookingPath(params.username, params.slug)}`;
  }
  const activeSubdomain = (params.bookingsHostname ?? '').trim().toLowerCase();
  if (activeSubdomain) {
    return `https://${activeSubdomain}/${cleanSlug}`;
  }
  const base = (params.fallbackAppUrl ?? '').replace(/\/+$/, '');
  const path = publicBookingPath(params.username, params.slug);
  return base ? `${base}${path}` : path;
}

async function resolveBookingUrlForEvent(
  env: Env,
  mailboxId: number,
  username: string,
  slug: string,
  fallbackAppUrl: string | null,
): Promise<string> {
  const db = env.DB;
  const map = await loadExplicitPublicBaseUrls(db, [mailboxId]);
  const explicitBaseUrl = map.get(mailboxId) ?? '';
  let bookingsHostname: string | null = null;
  if (!explicitBaseUrl) {
    const domRow = await first<{ domain_id: number; bookings_hostname: string | null }>(
      db,
      `SELECT d.id AS domain_id, d.bookings_hostname
         FROM mailboxes m
         JOIN domains d ON d.id = m.domain_id
        WHERE m.id = ?`,
      mailboxId,
    );
    bookingsHostname = domRow?.bookings_hostname?.trim().toLowerCase() || null;
    if (domRow && !bookingsHostname) {
      const provisioned = await ensureBookingsSubdomain(env, domRow.domain_id, { strict: false });
      if (provisioned.active) bookingsHostname = provisioned.hostname;
    }
  }
  return formatEventBookingUrl({
    explicitBaseUrl,
    bookingsHostname,
    fallbackAppUrl,
    username,
    slug,
  });
}

function publicCancelUrl(appUrl: string | null, cancelToken: string): string {
  const path = `/book/cancel/${encodeURIComponent(cancelToken)}`;
  const base = (appUrl ?? '').replace(/\/+$/, '');
  return base ? `${base}${path}` : path;
}

function bookingUid(bookingId: number, hostEmail: string): string {
  return `oinbox-booking-${bookingId}@${domainOf(hostEmail) || 'openinbox.local'}`;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

function parseDayIntervalsJson(
  raw: string | null | undefined,
  fallbackStart: string,
  fallbackEnd: string,
): AvailabilityInterval[] {
  const safeStart = fallbackStart?.trim() || '09:00';
  const safeEnd = fallbackEnd?.trim() || '17:00';
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const cleaned = parsed
          .filter(
            (iv): iv is AvailabilityInterval =>
              Boolean(iv) && typeof iv.startTime === 'string' && typeof iv.endTime === 'string',
          )
          .map((iv) => ({ startTime: iv.startTime.trim(), endTime: iv.endTime.trim() }))
          .filter((iv) => /^\d{2}:\d{2}$/.test(iv.startTime) && /^\d{2}:\d{2}$/.test(iv.endTime));
        if (cleaned.length > 0) return cleaned;
      }
    } catch {
      // Fall back to legacy single start_time / end_time columns.
    }
  }
  return [{ startTime: safeStart, endTime: safeEnd }];
}

async function loadUserAvailabilityInternal(
  db: D1Database,
  userId: number,
  fallbackTimezone?: string | null,
): Promise<{ timezone: string; bufferMinutes: number; days: AvailabilityDay[]; isConfigured: boolean }> {
  const safeFallback =
    fallbackTimezone && isValidTimezone(fallbackTimezone.trim()) ? fallbackTimezone.trim() : 'UTC';
  const rows = await all<AvailabilityRow>(
    db,
    'SELECT * FROM booking_availability WHERE user_id = ? ORDER BY day_of_week ASC',
    userId,
  );
  if (!rows.length) {
    return {
      timezone: safeFallback,
      bufferMinutes: 0,
      days: defaultAvailabilityDays().map((d) => ({
        ...d,
        intervals: [{ startTime: d.startTime, endTime: d.endTime }],
      })),
      isConfigured: false,
    };
  }
  const byDay = new Map(rows.map((r) => [r.day_of_week, r]));
  const preferredTzRow = rows.find((r) => r.timezone && r.timezone !== 'UTC' && isValidTimezone(r.timezone));
  const timezone = preferredTzRow
    ? preferredTzRow.timezone
    : isValidTimezone(rows[0].timezone)
      ? rows[0].timezone
      : safeFallback;
  const rawBuffer = rows.find((r) => typeof r.buffer_minutes === 'number')?.buffer_minutes ?? 0;
  const bufferMinutes = Math.max(0, Math.min(120, Math.round(rawBuffer)));
  const days: AvailabilityDay[] = [0, 1, 2, 3, 4, 5, 6].map((dow) => {
    const r = byDay.get(dow);
    if (!r) {
      return {
        dayOfWeek: dow,
        startTime: '09:00',
        endTime: '17:00',
        isEnabled: false,
        intervals: [{ startTime: '09:00', endTime: '17:00' }],
      };
    }
    const intervals = parseDayIntervalsJson(r.intervals_json, r.start_time, r.end_time);
    return {
      dayOfWeek: dow,
      startTime: intervals[0]?.startTime || r.start_time || '09:00',
      endTime: intervals[intervals.length - 1]?.endTime || r.end_time || '17:00',
      isEnabled: !!r.is_enabled,
      intervals,
    };
  });
  return { timezone, bufferMinutes, days, isConfigured: true };
}

// ── Authenticated Availability CRUD ──────────────────────────────────────────────────────────

export async function getUserAvailability(
  env: Env,
  user: SessionUser,
  fallbackTimezone?: string | null,
): Promise<UserAvailability> {
  const { timezone, bufferMinutes, days, isConfigured } = await loadUserAvailabilityInternal(
    env.DB,
    user.id,
    fallbackTimezone,
  );
  return {
    username: usernameFromEmail(user.email),
    timezone,
    bufferMinutes,
    days,
    isConfigured,
  };
}

export async function saveUserAvailability(
  env: Env,
  user: SessionUser,
  input: { timezone: string; bufferMinutes?: number; days: AvailabilityDay[] },
): Promise<UserAvailability> {
  const tz = input.timezone.trim() || 'UTC';
  if (!isValidTimezone(tz)) throw badRequest(`Invalid IANA timezone: ${tz}`);

  const bufferMinutes =
    input.bufferMinutes !== undefined ? Math.round(input.bufferMinutes) : 0;
  if (!Number.isFinite(bufferMinutes) || bufferMinutes < 0 || bufferMinutes > 120) {
    throw badRequest('Buffer between meetings must be between 0 and 120 minutes.');
  }

  const dayMap = new Map<number, { isEnabled: boolean; intervals: AvailabilityInterval[] }>();
  for (const d of input.days) {
    if (!Number.isInteger(d.dayOfWeek) || d.dayOfWeek < 0 || d.dayOfWeek > 6) {
      throw badRequest('dayOfWeek must be an integer between 0 (Sun) and 6 (Sat).');
    }
    const dayName = DAY_NAMES[d.dayOfWeek] ?? `day ${d.dayOfWeek}`;
    const rawIntervals: AvailabilityInterval[] =
      d.intervals && d.intervals.length > 0
        ? d.intervals.map((iv) => ({ startTime: iv.startTime.trim(), endTime: iv.endTime.trim() }))
        : [{ startTime: (d.startTime || '09:00').trim(), endTime: (d.endTime || '17:00').trim() }];

    if (rawIntervals.length > 6) {
      throw badRequest(`You can configure up to 6 time intervals on ${dayName}.`);
    }

    const parsed = rawIntervals.map((iv) => ({
      startTime: iv.startTime,
      endTime: iv.endTime,
      startMin: parseHhMm(iv.startTime),
      endMin: parseHhMm(iv.endTime),
    }));

    if (d.isEnabled) {
      for (const iv of parsed) {
        if (iv.endMin <= iv.startMin) {
          throw badRequest(`End time must be after start time on ${dayName}.`);
        }
      }
      parsed.sort((a, b) => a.startMin - b.startMin);
      for (let i = 1; i < parsed.length; i++) {
        if (parsed[i].startMin < parsed[i - 1].endMin) {
          throw badRequest(`Time intervals on ${dayName} cannot overlap.`);
        }
      }
    }

    dayMap.set(d.dayOfWeek, {
      isEnabled: Boolean(d.isEnabled),
      intervals: parsed.map((iv) => ({ startTime: iv.startTime, endTime: iv.endTime })),
    });
  }

  const stmts: D1PreparedStatement[] = [env.DB.prepare('DELETE FROM booking_availability WHERE user_id = ?').bind(user.id)];
  for (let dow = 0; dow <= 6; dow++) {
    const entry = dayMap.get(dow) ?? {
      isEnabled: false,
      intervals: [{ startTime: '09:00', endTime: '17:00' }],
    };
    const firstStart = entry.intervals[0]?.startTime || '09:00';
    const lastEnd = entry.intervals[entry.intervals.length - 1]?.endTime || '17:00';
    stmts.push(
      env.DB
        .prepare(
          `INSERT INTO booking_availability
            (id, user_id, timezone, day_of_week, start_time, end_time, is_enabled, intervals_json, buffer_minutes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          newId(),
          user.id,
          tz,
          dow,
          firstStart,
          lastEnd,
          entry.isEnabled ? 1 : 0,
          JSON.stringify(entry.intervals),
          bufferMinutes,
        ),
    );
  }
  await env.DB.batch(stmts);
  return getUserAvailability(env, user);
}

// ── Authenticated Event Types CRUD ───────────────────────────────────────────────────────────

function parseAttachmentsJson(raw: string | null | undefined): BookingEventAttachment[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is BookingEventAttachment =>
        Boolean(item) &&
        typeof item.id === 'string' &&
        typeof item.file_name === 'string' &&
        typeof item.r2_key === 'string' &&
        typeof item.mime_type === 'string' &&
        typeof item.size_bytes === 'number',
    );
  } catch {
    return [];
  }
}

async function resolveLinkedSignatureTemplateId(
  db: D1Database,
  userId: number,
  raw: string | null | undefined,
): Promise<string | null> {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const numericId = Number(trimmed);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) {
    throw badRequest('Invalid E-Signature template selected.');
  }
  const tpl = await first<{ id: number }>(
    db,
    'SELECT id FROM signature_templates WHERE id = ? AND user_id = ?',
    numericId,
    userId,
  );
  if (!tpl) throw notFound('Linked E-Signature template not found.');
  return String(tpl.id);
}

export async function listEventTypes(env: Env, user: SessionUser): Promise<BookingEventType[]> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const username = usernameFromEmail(user.email);
  const rows = await all<
    EventTypeRow & {
      domain_id: number;
      bookings_hostname: string | null;
      mailbox_address: string;
      mailbox_brand_label: string | null;
      mailbox_tracking_script: string | null;
      host_name: string;
    }
  >(
    db,
    `SELECT et.*, m.domain_id AS domain_id, d.bookings_hostname AS bookings_hostname,
            m.address AS mailbox_address, m.brand_label AS mailbox_brand_label,
            m.booking_tracking_script AS mailbox_tracking_script,
            COALESCE(NULLIF(m.display_name, ''), NULLIF(u.name, ''), u.email) AS host_name
       FROM booking_event_types et
       JOIN mailboxes m ON m.id = et.mailbox_id
       JOIN domains d ON d.id = m.domain_id
       JOIN users u ON u.id = et.user_id
      WHERE et.user_id = ? AND et.slug != ?
      ORDER BY et.created_at DESC`,
    user.id,
    DIRECT_INVITE_SENTINEL_SLUG,
  );
  if (!rows.length) return [];

  const [counts, templates, explicitBaseMap] = await Promise.all([
    all<{ event_type_id: number; cnt: number }>(
      db,
      `SELECT event_type_id, COUNT(*) AS cnt
         FROM bookings
        WHERE user_id = ? AND status = 'confirmed' AND start_time_utc >= ?
        GROUP BY event_type_id`,
      user.id,
      Date.now(),
    ),
    all<{ id: number; title: string }>(
      db,
      'SELECT id, title FROM signature_templates WHERE user_id = ?',
      user.id,
    ).catch(() => [] as { id: number; title: string }[]),
    loadExplicitPublicBaseUrls(
      db,
      rows.map((r) => r.mailbox_id),
    ),
  ]);
  const countMap = new Map(counts.map((c) => [c.event_type_id, c.cnt]));
  const templateTitleMap = new Map(templates.map((t) => [String(t.id), t.title]));

  // Automatically provision bookings.<domain> in Cloudflare (Custom Domain / DNS) for any domain
  // that does not have bookings_hostname provisioned yet and doesn't override public_base_url.
  const bookingsHostByDomain = new Map<number, string | null>();
  const domainsToProvision = new Set<number>();
  for (const r of rows) {
    const existingHost = r.bookings_hostname?.trim().toLowerCase() || null;
    bookingsHostByDomain.set(r.domain_id, existingHost);
    if (!existingHost && !(explicitBaseMap.get(r.mailbox_id) ?? '')) {
      domainsToProvision.add(r.domain_id);
    }
  }
  if (domainsToProvision.size > 0) {
    const results = await Promise.all(
      [...domainsToProvision].map((domainId) => ensureBookingsSubdomain(env, domainId, { strict: false })),
    );
    for (const res of results) {
      if (res.active) bookingsHostByDomain.set(res.domainId, res.hostname);
    }
  }

  return rows.map((r) => {
    const linkedId = r.linked_signature_template_id?.trim() || null;
    const linkedTitle = linkedId ? (templateTitleMap.get(linkedId) ?? null) : null;
    const explicitBase = explicitBaseMap.get(r.mailbox_id) ?? '';
    const bookingsHostname = bookingsHostByDomain.get(r.domain_id) ?? null;
    return {
      id: r.id,
      userId: r.user_id,
      mailboxId: r.mailbox_id,
      domainId: r.domain_id,
      mailboxAddress: r.mailbox_address,
      mailboxBrandLabel: r.mailbox_brand_label?.trim() || null,
      bookingsSubdomainActive: Boolean(bookingsHostname),
      hostName: r.host_name,
      username,
      slug: r.slug,
      title: r.title,
      description: r.description,
      durationMinutes: r.duration_minutes,
      locationType: r.location_type,
      locationValue: r.location_value,
      isActive: !!r.is_active,
      senderMode: normalizeSenderMode(r.sender_mode),
      companySenderPrefix: sanitizeCompanySenderPrefix(r.company_sender_prefix),
      attachments: parseAttachmentsJson(r.attachments_json),
      linkedSignatureTemplateId: linkedTitle ? linkedId : null,
      linkedSignatureTemplateTitle: linkedTitle,
      trackingScript: r.tracking_script?.trim() || null,
      mailboxTrackingScript: r.mailbox_tracking_script?.trim() || null,
      upcomingCount: countMap.get(r.id) ?? 0,
      bookingPath: publicBookingPath(username, r.slug),
      bookingUrl: formatEventBookingUrl({
        explicitBaseUrl: explicitBase,
        bookingsHostname,
        fallbackAppUrl: settings.appUrl,
        username,
        slug: r.slug,
      }),
      createdAt: r.created_at,
    };
  });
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
    senderMode?: BookingSenderMode;
    companySenderPrefix?: string;
    linkedSignatureTemplateId?: string | null;
    trackingScript?: string | null;
    timezone?: string;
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
  const senderMode = normalizeSenderMode(input.senderMode);
  const companySenderPrefix = sanitizeCompanySenderPrefix(input.companySenderPrefix);
  const cleanDescription = await sanitizeBookingDescription(input.description);
  const linkedTemplateId = await resolveLinkedSignatureTemplateId(db, user.id, input.linkedSignatureTemplateId);
  let cleanTrackingScript: string | null = null;
  if (input.trackingScript !== undefined) {
    try {
      cleanTrackingScript = validateAndNormalizeTrackingScript(input.trackingScript);
    } catch (e) {
      throw badRequest(e instanceof Error ? e.message : 'Invalid tracking script.');
    }
  }
  const id = newId();
  const now = Date.now();

  await run(
    db,
    `INSERT INTO booking_event_types
      (id, user_id, mailbox_id, slug, title, description, duration_minutes, location_type, location_value, is_active, sender_mode, company_sender_prefix, attachments_json, linked_signature_template_id, tracking_script, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)`,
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
    senderMode,
    companySenderPrefix,
    linkedTemplateId,
    cleanTrackingScript,
    now,
  );

  // Seed default availability rows if this user has none yet (using host's detected IANA timezone, not raw UTC).
  const hasAvail = await first(db, 'SELECT 1 FROM booking_availability WHERE user_id = ? LIMIT 1', user.id);
  if (!hasAvail) {
    const seedTz = input.timezone && isValidTimezone(input.timezone.trim()) ? input.timezone.trim() : 'UTC';
    await saveUserAvailability(env, user, { timezone: seedTz, days: defaultAvailabilityDays() });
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
    senderMode?: BookingSenderMode;
    companySenderPrefix?: string;
    linkedSignatureTemplateId?: string | null;
    trackingScript?: string | null;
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
  const senderMode = patch.senderMode !== undefined ? normalizeSenderMode(patch.senderMode) : normalizeSenderMode(existing.sender_mode);
  const companySenderPrefix =
    patch.companySenderPrefix !== undefined
      ? sanitizeCompanySenderPrefix(patch.companySenderPrefix)
      : sanitizeCompanySenderPrefix(existing.company_sender_prefix);
  const cleanDescription = patch.description !== undefined ? await sanitizeBookingDescription(patch.description) : existing.description;
  const linkedTemplateId =
    patch.linkedSignatureTemplateId !== undefined
      ? await resolveLinkedSignatureTemplateId(db, user.id, patch.linkedSignatureTemplateId)
      : (existing.linked_signature_template_id ?? null);
  let cleanTrackingScript: string | null = existing.tracking_script ?? null;
  if (patch.trackingScript !== undefined) {
    try {
      cleanTrackingScript = validateAndNormalizeTrackingScript(patch.trackingScript);
    } catch (e) {
      throw badRequest(e instanceof Error ? e.message : 'Invalid tracking script.');
    }
  }

  await run(
    db,
    `UPDATE booking_event_types
        SET mailbox_id = ?, slug = ?, title = ?, description = ?, duration_minutes = ?,
            location_type = ?, location_value = ?, is_active = ?, sender_mode = ?, company_sender_prefix = ?, linked_signature_template_id = ?, tracking_script = ?
      WHERE id = ? AND user_id = ?`,
    mailboxId,
    slug,
    title,
    cleanDescription,
    patch.durationMinutes !== undefined ? Math.min(Math.max(Number(patch.durationMinutes) || 30, 5), 480) : existing.duration_minutes,
    locationType,
    patch.locationValue !== undefined ? patch.locationValue.trim().slice(0, 500) : existing.location_value,
    patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existing.is_active,
    senderMode,
    companySenderPrefix,
    linkedTemplateId,
    cleanTrackingScript,
    id,
    user.id,
  );

  const list = await listEventTypes(env, user);
  const updated = list.find((e) => e.id === id);
  if (!updated) throw notFound('Event type not found.');
  return updated;
}

export async function addEventTypeAttachment(
  env: Env,
  user: SessionUser,
  eventTypeId: number,
  file: { filename: string; contentType: string; bytes: Uint8Array },
): Promise<BookingEventType> {
  const db = env.DB;
  const existing = await first<EventTypeRow>(db, 'SELECT * FROM booking_event_types WHERE id = ? AND user_id = ?', eventTypeId, user.id);
  if (!existing) throw notFound('Event type not found.');
  await assertMailbox(db, user, existing.mailbox_id);

  const current = parseAttachmentsJson(existing.attachments_json);
  if (current.length >= MAX_BOOKING_EVENT_ATTACHMENTS) {
    throw badRequest(`You can attach up to ${MAX_BOOKING_EVENT_ATTACHMENTS} files per event type.`);
  }

  const currentBytes = current.reduce((sum, a) => sum + a.size_bytes, 0);
  if (currentBytes + file.bytes.byteLength > MAX_BOOKING_EVENT_ATTACHMENTS_BYTES) {
    throw badRequest('Total attachments per event type cannot exceed 5 MB.');
  }

  const fileName = sanitizeAttachmentFilename(file.filename);
  const mimeType = validateBookingAttachmentType(fileName, file.contentType);
  const attachmentId = randomToken(10);
  const relativeKey = `booking/u${user.id}/m${existing.mailbox_id}/et-${existing.id}/${attachmentId}-${fileName}`;
  const storedKey = await putBookingAttachmentFile(env, relativeKey, file.bytes, mimeType);

  const next: BookingEventAttachment[] = [
    ...current,
    {
      id: attachmentId,
      file_name: fileName,
      r2_key: storedKey,
      mime_type: mimeType,
      size_bytes: file.bytes.byteLength,
    },
  ];

  await run(
    db,
    'UPDATE booking_event_types SET attachments_json = ? WHERE id = ? AND user_id = ?',
    JSON.stringify(next),
    eventTypeId,
    user.id,
  );

  const list = await listEventTypes(env, user);
  const updated = list.find((e) => e.id === eventTypeId);
  if (!updated) throw notFound('Event type not found.');
  return updated;
}

export async function removeEventTypeAttachment(
  env: Env,
  user: SessionUser,
  eventTypeId: number,
  attachmentId: string,
): Promise<BookingEventType> {
  const db = env.DB;
  const existing = await first<EventTypeRow>(db, 'SELECT * FROM booking_event_types WHERE id = ? AND user_id = ?', eventTypeId, user.id);
  if (!existing) throw notFound('Event type not found.');
  await assertMailbox(db, user, existing.mailbox_id);

  const current = parseAttachmentsJson(existing.attachments_json);
  const target = current.find((a) => a.id === attachmentId);
  if (!target) throw notFound('Attachment not found.');

  const remaining = current.filter((a) => a.id !== attachmentId);
  await run(
    db,
    'UPDATE booking_event_types SET attachments_json = ? WHERE id = ? AND user_id = ?',
    JSON.stringify(remaining),
    eventTypeId,
    user.id,
  );
  await deleteBookingAttachmentFile(env, target.r2_key).catch(() => undefined);

  const list = await listEventTypes(env, user);
  const updated = list.find((e) => e.id === eventTypeId);
  if (!updated) throw notFound('Event type not found.');
  return updated;
}

export async function deleteEventType(env: Env, user: SessionUser, id: number): Promise<void> {
  const existing = await first<EventTypeRow>(env.DB, 'SELECT * FROM booking_event_types WHERE id = ? AND user_id = ?', id, user.id);
  if (!existing) throw notFound('Event type not found.');
  const attachments = parseAttachmentsJson(existing.attachments_json);

  const res = await run(env.DB, 'DELETE FROM booking_event_types WHERE id = ? AND user_id = ?', id, user.id);
  if (!res.meta.changes) throw notFound('Event type not found.');

  if (attachments.length) {
    await Promise.allSettled(attachments.map((a) => deleteBookingAttachmentFile(env, a.r2_key)));
  }
}

// ── Public Event Lookup & Slot Calculation (/book/:username/:slug) ───────────────────────────

interface ResolvedPublicEvent extends EventTypeRow {
  mailbox_address: string;
  mailbox_display_name?: string | null;
  mailbox_brand_label?: string | null;
  mailbox_tracking_script?: string | null;
  host_name: string;
  user_name?: string | null;
  user_email: string;
}

async function resolvePublicEvent(db: D1Database, username: string, slug: string): Promise<ResolvedPublicEvent> {
  const targetUser = username.toLowerCase().trim();
  const targetSlug = slug.toLowerCase().trim();
  const candidates = await all<ResolvedPublicEvent>(
    db,
    `SELECT et.*, m.address AS mailbox_address, m.display_name AS mailbox_display_name, m.brand_label AS mailbox_brand_label,
            m.booking_tracking_script AS mailbox_tracking_script,
            COALESCE(NULLIF(m.display_name, ''), NULLIF(u.name, ''), u.email) AS host_name,
            u.name AS user_name, u.email AS user_email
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
  const brand = await resolveDomainBrandForMailbox(env.DB, ev.mailbox_id, {
    appUrl: settings.appUrl,
    fallbackInstanceName: settings.instanceName,
  });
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
    brandName: brand.companyName,
    brandLogoUrl: brand.logoPath,
    trackingScript: resolveEffectiveTrackingScript(ev.tracking_script, ev.mailbox_tracking_script),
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
    bufferMinutes: avail.bufferMinutes,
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

// On fresh databases bookings.event_type_id is nullable, so direct ad-hoc invites store NULL.
// On existing live D1 databases created before migration 0026 where event_type_id still has NOT NULL,
// fall back safely to an inactive internal sentinel row without risking a destructive table rebuild.
async function resolveDirectInviteEventTypeId(db: D1Database, userId: number, mailboxId: number): Promise<number | null> {
  const info = await db.prepare('PRAGMA table_info(bookings)').all<{ name: string; notnull: number }>();
  const col = info.results?.find((c) => c.name === 'event_type_id');
  if (!col || col.notnull === 0) return null;

  const existing = await first<{ id: number }>(
    db,
    'SELECT id FROM booking_event_types WHERE user_id = ? AND slug = ?',
    userId,
    DIRECT_INVITE_SENTINEL_SLUG,
  );
  if (existing) return existing.id;

  const sentinelId = newId();
  await run(
    db,
    `INSERT OR IGNORE INTO booking_event_types
      (id, user_id, mailbox_id, slug, title, description, duration_minutes, location_type, location_value, is_active, created_at)
     VALUES (?, ?, ?, ?, 'Direct Calendar Invite', '', 30, 'custom_link', '', 0, ?)`,
    sentinelId,
    userId,
    mailboxId,
    DIRECT_INVITE_SENTINEL_SLUG,
    Date.now(),
  );
  const resolved = await first<{ id: number }>(
    db,
    'SELECT id FROM booking_event_types WHERE user_id = ? AND slug = ?',
    userId,
    DIRECT_INVITE_SENTINEL_SLUG,
  );
  return resolved?.id ?? sentinelId;
}

async function createConfirmedBookingInternal(
  env: Env,
  ev: Omit<ResolvedPublicEvent, 'id'> & { id: number | null },
  input: {
    startTimeUtc: number;
    endTimeUtc: number;
    guestName: string;
    primaryGreetingName?: string;
    guestEmail: string;
    guestTimezone: string;
    guestNotes?: string;
    additionalGuests?: RecipientInput[];
    senderModeOverride?: BookingSenderMode;
    companySenderPrefixOverride?: string;
    originUrl?: string;
    isDirectInvite?: boolean;
    customTitle?: string | null;
    customLocation?: string | null;
    customDurationMinutes?: number | null;
    skipHostEmail?: boolean;
    skipActivityLog?: boolean;
  },
): Promise<{
  booking: BookingConfirmation;
  sentCount: number;
  failedRecipients: Array<{ email: string; error: string }>;
}> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const avail = await loadUserAvailabilityInternal(db, ev.user_id);
  const hostTz = avail.timezone;

  const guestName = input.guestName.trim().slice(0, 120);
  const guestEmail = normalizeAddress(input.guestEmail);
  if (!guestName) throw badRequest('Please enter your name.');
  if (!isValidAddress(guestEmail)) throw badRequest('Please enter a valid email address.');

  const hostNorm = normalizeAddress(ev.mailbox_address);
  const additionalGuestEntries = parseNamedRecipientsStrict(input.additionalGuests ?? [], 20).filter(
    (g) => g.email !== guestEmail && g.email !== hostNorm,
  );
  const additionalGuests = additionalGuestEntries.map((g) => g.email);

  // Lookup crm_contacts full_name for primary and additional guests (scoped to host user_id)
  const crmNames = await lookupCrmFullNames(db, ev.user_id, [guestEmail, ...additionalGuests]);
  const primaryGreetingName =
    (input.primaryGreetingName !== undefined ? input.primaryGreetingName.trim() : guestName) ||
    crmNames.get(guestEmail) ||
    '';

  const effectiveSenderMode = normalizeSenderMode(input.senderModeOverride ?? ev.sender_mode);
  const effectiveCompanyPrefix = sanitizeCompanySenderPrefix(
    input.companySenderPrefixOverride ?? ev.company_sender_prefix,
  );

  const id = newId();
  const cancelToken = randomToken(24);
  const guestNotes = (input.guestNotes ?? '').trim().slice(0, 2000);
  const guestTz = input.guestTimezone && isValidTimezone(input.guestTimezone) ? input.guestTimezone : hostTz;
  const now = Date.now();
  const storedEventTypeId = ev.id !== null ? ev.id : await resolveDirectInviteEventTypeId(db, ev.user_id, ev.mailbox_id);
  const storedTitle = input.customTitle !== undefined ? input.customTitle : null;
  const storedLocation = input.customLocation !== undefined ? input.customLocation : null;
  const storedDuration = input.customDurationMinutes !== undefined ? input.customDurationMinutes : null;

  await run(
    db,
    `INSERT INTO bookings
      (id, event_type_id, user_id, mailbox_id, custom_title, custom_location, custom_duration_minutes, guest_name, guest_email, guest_notes, guest_timezone, additional_guests, sender_mode, company_sender_prefix, start_time_utc, end_time_utc, status, cancel_token, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`,
    id,
    storedEventTypeId,
    ev.user_id,
    ev.mailbox_id,
    storedTitle,
    storedLocation,
    storedDuration,
    guestName,
    guestEmail,
    guestNotes,
    guestTz,
    JSON.stringify(additionalGuests),
    effectiveSenderMode,
    effectiveCompanyPrefix,
    input.startTimeUtc,
    input.endTimeUtc,
    cancelToken,
    now,
  );

  const brand = await resolveDomainBrandForMailbox(db, ev.mailbox_id, {
    appUrl: settings.appUrl,
    originUrl: input.originUrl,
    fallbackInstanceName: settings.instanceName,
  });
  const sender = resolveBookingSenderIdentity({
    senderMode: effectiveSenderMode,
    companySenderPrefix: effectiveCompanyPrefix,
    hostName: ev.host_name,
    mailboxAddress: ev.mailbox_address,
    mailboxBrandLabel: ev.mailbox_brand_label,
    brandCompanyName: brand.companyName,
    brandHasCustomBrand: brand.hasCustomBrand,
  });
  const locationDisplay = formatLocationDisplay(ev.location_type, ev.location_value);
  const cancelUrl = publicCancelUrl(brand.publicBaseUrl ?? settings.appUrl, cancelToken);
  const friendlyGuest = formatFriendlyRange(input.startTimeUtc, input.endTimeUtc, guestTz);
  const friendlyHost = formatFriendlyRange(input.startTimeUtc, input.endTimeUtc, hostTz);
  const eventDescriptionPlain = descriptionHtmlToPlainText(ev.description);
  const eventDescriptionEmailHtml = await renderBookingDescriptionEmailHtml(ev.description);

  // 1. Auto-create a personalized E-Signature request if this Event Type links a template.
  let autoSignature: {
    id: number;
    templateTitle: string;
    signingPath: string;
    signingUrl: string;
  } | null = null;
  const linkedTplId = ev.linked_signature_template_id ? Number(ev.linked_signature_template_id) : 0;
  if (Number.isSafeInteger(linkedTplId) && linkedTplId > 0) {
    const createdSig = await createBookingLinkedSignatureRequest(env, {
      userId: ev.user_id,
      mailboxId: ev.mailbox_id,
      senderName: ev.host_name,
      senderEmail: ev.mailbox_address,
      templateId: linkedTplId,
      signerName: guestName,
      signerEmail: guestEmail,
      bookingTitle: ev.title,
      bookingId: id,
    }).catch(() => null);
    if (createdSig) {
      autoSignature = {
        id: createdSig.id,
        templateTitle: createdSig.templateTitle,
        signingPath: createdSig.signingPath,
        signingUrl: createdSig.signingUrl,
      };
    }
  }

  // 2. Fetch any static confirmation attachments from R2 (or D1 fallback).
  const staticAttachmentMeta = parseAttachmentsJson(ev.attachments_json);
  const staticAttachments: Array<{ filename: string; contentType: string; content: Uint8Array }> = [];
  for (const meta of staticAttachmentMeta) {
    const bytes = await getBookingAttachmentFile(env, meta.r2_key).catch(() => null);
    if (bytes && bytes.byteLength > 0) {
      staticAttachments.push({
        filename: meta.file_name,
        contentType: meta.mime_type || 'application/octet-stream',
        content: bytes,
      });
    }
  }

  const resolvedAdditionalGuests = additionalGuestEntries.map((g) => ({
    email: g.email,
    name: g.name || crmNames.get(g.email) || '',
  }));

  const icsAdditionalAttendees: Array<{ name?: string; email: string; partstat?: 'ACCEPTED' | 'NEEDS-ACTION' | 'DECLINED' }> = [
    ...(sender.includeHostAsAttendee
      ? [{ name: ev.host_name, email: ev.mailbox_address, partstat: 'ACCEPTED' as const }]
      : []),
    ...resolvedAdditionalGuests.map((g) => ({ name: g.name || undefined, email: g.email })),
  ];

  const ics = buildIcsInvite({
    uid: bookingUid(id, ev.mailbox_address),
    method: 'REQUEST',
    sequence: 0,
    startTimeUtc: input.startTimeUtc,
    endTimeUtc: input.endTimeUtc,
    summary: input.isDirectInvite ? ev.title : `${ev.title} (${ev.host_name} & ${guestName})`,
    description: [
      `Event: ${ev.title}`,
      eventDescriptionPlain ? `\n${eventDescriptionPlain}\n` : '',
      autoSignature ? `Review & Sign (${autoSignature.templateTitle}): ${autoSignature.signingUrl}` : '',
      `Host: ${ev.host_name} <${ev.mailbox_address}>`,
      `Guest: ${guestName} <${guestEmail}>`,
      additionalGuests.length ? `Additional guests: ${additionalGuests.join(', ')}` : '',
      `Location: ${locationDisplay}`,
      guestNotes ? `Notes: ${guestNotes}` : '',
      `Cancel booking: ${cancelUrl}`,
    ]
      .filter(Boolean)
      .join('\n'),
    location: locationDisplay,
    organizerName: sender.organizerName,
    organizerEmail: sender.organizerEmail,
    attendeeName: primaryGreetingName || guestName,
    attendeeEmail: guestEmail,
    additionalAttendees: icsAdditionalAttendees,
  });

  const icsAttachment = {
    filename: 'invite.ics',
    contentType: 'text/calendar; charset=utf-8; method=REQUEST',
    content: new Uint8Array(Buffer.from(ics, 'utf8')),
  };

  const guestAttachments = [icsAttachment, ...staticAttachments];
  const hostBodyName = formatHostBodyName(ev.mailbox_display_name, ev.user_name, ev.mailbox_address);

  const signatureCalloutHtml = autoSignature
    ? `<div style="margin:16px 0;padding:14px 16px;border-radius:10px;background:#eef0ff;border:1px solid #c7d2fe;color:#1e1b4b">
        <div style="font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;color:#4338ca;margin-bottom:4px">Document to Review &amp; Sign</div>
        <p style="margin:0 0 12px 0;font-size:14px;color:#1e1b4b">Please review and sign <strong>${escapeHtml(autoSignature.templateTitle)}</strong> ahead of our meeting.</p>
        <a href="${escapeHtml(autoSignature.signingUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;background:#4f46e5;color:#ffffff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px">Review &amp; Sign Document</a>
        <div style="margin-top:8px;font-size:12px;color:#4338ca;word-break:break-all">${escapeHtml(autoSignature.signingUrl)}</div>
      </div>`
    : '';

  const brandHeaderHtml = renderBrandedEmailHeaderHtml(brand);

  const renderGuestBody = (recipientGreetingName: string) => {
    const greeting = formatPersonalGreeting(recipientGreetingName);
    const introPlain = input.isDirectInvite
      ? `${hostBodyName} invited you to "${ev.title}".`
      : `Your booking for "${ev.title}" with ${hostBodyName} is confirmed.`;
    const introHtml = input.isDirectInvite
      ? `<strong>${escapeHtml(hostBodyName)}</strong> invited you to <strong>${escapeHtml(ev.title)}</strong>.`
      : `Your booking for <strong>${escapeHtml(ev.title)}</strong> with ${escapeHtml(hostBodyName)} is confirmed.`;
    const text = [
      greeting,
      '',
      introPlain,
      eventDescriptionPlain ? `\n${eventDescriptionPlain}` : '',
      '',
      `When: ${friendlyGuest}`,
      `Where: ${locationDisplay}`,
      additionalGuests.length ? `Guests: ${[guestEmail, ...additionalGuests].join(', ')}` : '',
      guestNotes ? `Notes: ${guestNotes}` : '',
      autoSignature ? `\nAction required — Review & Sign "${autoSignature.templateTitle}": ${autoSignature.signingUrl}` : '',
      '',
      staticAttachments.length
        ? `Attached: invite.ics and ${staticAttachments.map((a) => a.filename).join(', ')}.`
        : 'A calendar invite (invite.ics) is attached to this email.',
      `Need to cancel? ${cancelUrl}`,
    ]
      .filter((line, i, arr) => line !== '' || arr[i - 1] !== '')
      .join('\n');

    const html = `<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.55;color:#111">
    ${brandHeaderHtml}
    <p>${escapeHtml(greeting)}</p>
    <p>${introHtml}</p>
    ${eventDescriptionEmailHtml ? `<div style="margin:12px 0;padding:12px 14px;border-radius:8px;background:#f8f9fb;border:1px solid #e5e7eb;color:#374151;font-size:14px;line-height:1.55">${eventDescriptionEmailHtml}</div>` : ''}
    ${signatureCalloutHtml}
    <p><strong>When:</strong> ${escapeHtml(friendlyGuest)}<br/><strong>Where:</strong> ${escapeHtml(locationDisplay)}${additionalGuests.length ? `<br/><strong>Guests:</strong> ${escapeHtml([guestEmail, ...additionalGuests].join(', '))}` : ''}${guestNotes ? `<br/><strong>Notes:</strong> ${escapeHtml(guestNotes)}` : ''}</p>
    <p>${
      staticAttachments.length
        ? `A calendar invite (<code>invite.ics</code>) and ${staticAttachments.length === 1 ? `<code>${escapeHtml(staticAttachments[0].filename)}</code>` : `${staticAttachments.length} attached files`} are included with this email.`
        : 'A calendar invite (<code>invite.ics</code>) is attached to this email.'
    }</p>
    <p style="font-size:12px;color:#555">Need to cancel? <a href="${escapeHtml(cancelUrl)}" style="color:#4f46e5;text-decoration:underline">${escapeHtml(cancelUrl)}</a></p>
  </div>`;

    return { text, html };
  };

  const hostText = [
    input.isDirectInvite ? `Calendar invite sent: ${ev.title}` : `New booking confirmed: ${ev.title}`,
    '',
    `Guest: ${guestName} <${guestEmail}>`,
    additionalGuests.length ? `Additional guests: ${additionalGuests.join(', ')}` : '',
    `When: ${friendlyHost}`,
    `Where: ${locationDisplay}`,
    eventDescriptionPlain ? `Event details:\n${eventDescriptionPlain}` : '',
    guestNotes ? `Notes: ${guestNotes}` : '',
    autoSignature ? `Auto-generated E-Signature Request (DOC-${autoSignature.id} · ${autoSignature.templateTitle}): ${autoSignature.signingUrl}` : '',
    staticAttachments.length ? `Guest received static attachments: ${staticAttachments.map((a) => a.filename).join(', ')}` : '',
    `Cancel link: ${cancelUrl}`,
  ]
    .filter(Boolean)
    .join('\n');

  // Send personalized confirmation + .ics to primary guest, every additional guest, and host mailbox.
  const guestTargets: Array<{ name: string; address: string; greetingName: string }> = [
    { name: primaryGreetingName || guestName, address: guestEmail, greetingName: primaryGreetingName },
    ...resolvedAdditionalGuests.map((g) => ({ name: g.name, address: g.email, greetingName: g.name })),
  ];

  const guestSubject = input.isDirectInvite
    ? `Invitation: ${ev.title} (${friendlyGuest})`
    : `Confirmed: ${ev.title} (${friendlyGuest})`;
  const hostSubject = input.isDirectInvite
    ? `Calendar Invite Sent: ${ev.title} with ${guestName}`
    : `New Booking: ${ev.title} with ${guestName}`;

  const [guestSendResults] = await Promise.all([
    Promise.all(
      guestTargets.map(async (target) => {
        const body = renderGuestBody(target.greetingName);
        const res = await sendTransactionalEmail(env, {
          mailboxId: ev.mailbox_id,
          from: sender.from,
          replyTo: sender.replyTo,
          to: [{ name: target.name, address: target.address }],
          subject: guestSubject,
          text: body.text,
          html: body.html,
          attachments: guestAttachments,
        });
        return { email: target.address, sent: res.sent, error: res.error };
      }),
    ),
    input.skipHostEmail
      ? Promise.resolve(null)
      : sendTransactionalEmail(env, {
          mailboxId: ev.mailbox_id,
          from: sender.from,
          replyTo: sender.replyTo,
          to: [{ name: ev.host_name, address: ev.mailbox_address }],
          subject: hostSubject,
          text: hostText,
          attachments: [icsAttachment],
        }),
  ]);

  const sentCount = guestSendResults.filter((r) => r.sent).length;
  const failedRecipients = guestSendResults
    .filter((r) => !r.sent)
    .map((r) => ({ email: r.email, error: r.error || 'Sending provider rejected or skipped delivery.' }));

  if (!input.skipActivityLog) {
    await logActivity(db, {
      userId: ev.user_id,
      mailboxId: ev.mailbox_id,
      eventType: 'booking.created',
      title: input.isDirectInvite ? `Calendar Invite: ${ev.title} with ${guestName}` : `New Booking: ${ev.title} with ${guestName}`,
      description: `${friendlyHost} · ${guestEmail}${additionalGuests.length ? ` (+${additionalGuests.length} guest${additionalGuests.length === 1 ? '' : 's'})` : ''}`,
      actionUrl: '/calendar?tab=bookings',
    });
  }

  const booking: BookingConfirmation = {
    id,
    eventTypeTitle: ev.title,
    hostName: ev.host_name,
    hostEmail: ev.mailbox_address,
    guestName,
    guestEmail,
    guestTimezone: guestTz,
    guestNotes,
    additionalGuests,
    locationType: ev.location_type,
    locationValue: ev.location_value,
    startTimeUtc: input.startTimeUtc,
    endTimeUtc: input.endTimeUtc,
    startIso: new Date(input.startTimeUtc).toISOString(),
    endIso: new Date(input.endTimeUtc).toISOString(),
    status: 'confirmed',
    cancelToken,
    cancelUrl,
    icsDownloadUrl: `/api/public/book/ics/${cancelToken}`,
    emailSent: sentCount > 0,
    attachedFilesCount: staticAttachments.length,
    signatureRequest: autoSignature,
  };

  return { booking, sentCount, failedRecipients };
}

async function createPublicBookingForEvent(
  env: Env,
  ev: ResolvedPublicEvent,
  input: {
    startIso: string;
    guestName: string;
    guestEmail: string;
    guestTimezone?: string;
    guestNotes?: string;
    additionalGuests?: RecipientInput[];
    originUrl?: string;
  },
): Promise<BookingConfirmation> {
  const startTimeUtc = Date.parse(input.startIso);
  if (!Number.isFinite(startTimeUtc)) throw badRequest('Invalid start time.');

  const avail = await loadUserAvailabilityInternal(env.DB, ev.user_id);
  const hostTz = avail.timezone;
  const guestTz = input.guestTimezone && isValidTimezone(input.guestTimezone) ? input.guestTimezone : hostTz;
  const slotDate = formatDateInTz(startTimeUtc, hostTz);

  const { slots } = await computeOpenSlotsForEvent(env.DB, ev, slotDate, slotDate, 0);
  const matched = slots.find((s) => s.startTimeUtc === startTimeUtc);
  if (!matched) throw conflict('That time slot is no longer available. Please choose another time.');

  const { booking } = await createConfirmedBookingInternal(env, ev, {
    startTimeUtc: matched.startTimeUtc,
    endTimeUtc: matched.endTimeUtc,
    guestName: input.guestName,
    guestEmail: input.guestEmail,
    guestTimezone: guestTz,
    guestNotes: input.guestNotes,
    additionalGuests: input.additionalGuests,
    originUrl: input.originUrl,
  });
  return booking;
}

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
    additionalGuests?: RecipientInput[];
    originUrl?: string;
  },
): Promise<BookingConfirmation> {
  const ev = await resolvePublicEvent(env.DB, username, slug);
  return createPublicBookingForEvent(env, ev, input);
}

interface JoinedBookingRow extends BookingRow {
  et_title: string;
  et_slug: string;
  et_description: string;
  et_duration: number;
  et_location_type: BookingLocationType;
  et_location_value: string;
  et_sender_mode?: BookingSenderMode | null;
  et_company_sender_prefix?: string | null;
  mailbox_id: number;
  mailbox_address: string;
  mailbox_brand_label?: string | null;
  host_name: string;
}

async function loadBookingWithHostByToken(db: D1Database, cancelToken: string): Promise<JoinedBookingRow | null> {
  return first<JoinedBookingRow>(
    db,
    `SELECT b.*,
            COALESCE(NULLIF(b.custom_title, ''), et.title, 'Meeting') AS et_title,
            COALESCE(et.slug, '') AS et_slug,
            COALESCE(et.description, '') AS et_description,
            COALESCE(b.custom_duration_minutes, et.duration_minutes, CAST(ROUND((b.end_time_utc - b.start_time_utc) / 60000.0) AS INTEGER)) AS et_duration,
            COALESCE(et.location_type, 'custom_link') AS et_location_type,
            COALESCE(NULLIF(b.custom_location, ''), et.location_value, '') AS et_location_value,
            et.sender_mode AS et_sender_mode,
            et.company_sender_prefix AS et_company_sender_prefix,
            COALESCE(b.mailbox_id, et.mailbox_id) AS mailbox_id,
            m.address AS mailbox_address,
            m.brand_label AS mailbox_brand_label,
            COALESCE(NULLIF(m.display_name, ''), u.name, u.email) AS host_name
       FROM bookings b
       LEFT JOIN booking_event_types et ON et.id = b.event_type_id
       JOIN mailboxes m ON m.id = COALESCE(b.mailbox_id, et.mailbox_id)
       JOIN users u ON u.id = b.user_id
      WHERE b.cancel_token = ?`,
    cancelToken,
  );
}

export async function getPublicBookingByCancelToken(env: Env, cancelToken: string): Promise<PublicCancelBookingInfo> {
  const settings = await loadSettings(env.DB);
  const row = await loadBookingWithHostByToken(env.DB, cancelToken);
  if (!row) throw notFound('Booking not found.');
  const brand = await resolveDomainBrandForMailbox(env.DB, row.mailbox_id, {
    appUrl: settings.appUrl,
    fallbackInstanceName: settings.instanceName,
  });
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
    brandName: brand.companyName,
    brandLogoUrl: brand.logoPath,
  };
}

export async function getBookingIcsByCancelToken(env: Env, cancelToken: string): Promise<{ filename: string; ics: string }> {
  const row = await loadBookingWithHostByToken(env.DB, cancelToken);
  if (!row) throw notFound('Booking invite not found.');
  const settings = await loadSettings(env.DB);
  const brand = await resolveDomainBrandForMailbox(env.DB, row.mailbox_id, {
    appUrl: settings.appUrl,
    fallbackInstanceName: settings.instanceName,
  });
  const sender = resolveBookingSenderIdentity({
    senderMode: row.sender_mode ?? row.et_sender_mode,
    companySenderPrefix: row.company_sender_prefix ?? row.et_company_sender_prefix,
    hostName: row.host_name,
    mailboxAddress: row.mailbox_address,
    mailboxBrandLabel: row.mailbox_brand_label,
    brandCompanyName: brand.companyName,
    brandHasCustomBrand: brand.hasCustomBrand,
  });
  const additionalGuests = parseAdditionalGuestsJson(row.additional_guests);
  const icsAdditionalAttendees: Array<{ name?: string; email: string; partstat?: 'ACCEPTED' | 'NEEDS-ACTION' | 'DECLINED' }> = [
    ...(sender.includeHostAsAttendee
      ? [{ name: row.host_name, email: row.mailbox_address, partstat: 'ACCEPTED' as const }]
      : []),
    ...additionalGuests.map((email) => ({ email })),
  ];
  const eventDescriptionPlain = descriptionHtmlToPlainText(row.et_description);
  const icsDescription = [
    eventDescriptionPlain,
    row.guest_notes ? `Notes: ${row.guest_notes}` : '',
  ]
    .filter(Boolean)
    .join('\n\n') || (brand.hasCustomBrand ? `Scheduled with ${row.host_name} (${brand.companyName})` : `Scheduled via ${settings.instanceName} with ${row.host_name}`);
  const ics = buildIcsInvite({
    uid: bookingUid(row.id, row.mailbox_address),
    method: row.status === 'cancelled' ? 'CANCEL' : 'REQUEST',
    sequence: row.status === 'cancelled' ? 1 : 0,
    startTimeUtc: row.start_time_utc,
    endTimeUtc: row.end_time_utc,
    summary: `${row.et_title} (${row.host_name} & ${row.guest_name})`,
    description: icsDescription,
    location: formatLocationDisplay(row.et_location_type, row.et_location_value),
    organizerName: sender.organizerName,
    organizerEmail: sender.organizerEmail,
    attendeeName: row.guest_name,
    attendeeEmail: row.guest_email,
    additionalAttendees: icsAdditionalAttendees,
  });
  return { filename: 'invite.ics', ics };
}

async function executeCancel(env: Env, row: JoinedBookingRow, reason?: string, originUrl?: string): Promise<void> {
  if (row.status === 'cancelled') return;
  await run(env.DB, "UPDATE bookings SET status = 'cancelled' WHERE id = ?", row.id);
  const settings = await loadSettings(env.DB);
  const brand = await resolveDomainBrandForMailbox(env.DB, row.mailbox_id, {
    appUrl: settings.appUrl,
    originUrl,
    fallbackInstanceName: settings.instanceName,
  });
  const sender = resolveBookingSenderIdentity({
    senderMode: row.sender_mode ?? row.et_sender_mode,
    companySenderPrefix: row.company_sender_prefix ?? row.et_company_sender_prefix,
    hostName: row.host_name,
    mailboxAddress: row.mailbox_address,
    mailboxBrandLabel: row.mailbox_brand_label,
    brandCompanyName: brand.companyName,
    brandHasCustomBrand: brand.hasCustomBrand,
  });

  const additionalGuests = parseAdditionalGuestsJson(row.additional_guests);
  const icsAdditionalAttendees: Array<{ name?: string; email: string; partstat?: 'ACCEPTED' | 'NEEDS-ACTION' | 'DECLINED' }> = [
    ...(sender.includeHostAsAttendee
      ? [{ name: row.host_name, email: row.mailbox_address, partstat: 'DECLINED' as const }]
      : []),
    ...additionalGuests.map((email) => ({ email })),
  ];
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
    organizerName: sender.organizerName,
    organizerEmail: sender.organizerEmail,
    attendeeName: row.guest_name,
    attendeeEmail: row.guest_email,
    additionalAttendees: icsAdditionalAttendees,
  });

  const icsAttachment = {
    filename: 'cancel.ics',
    contentType: 'text/calendar; charset=utf-8; method=CANCEL',
    content: new Uint8Array(Buffer.from(ics, 'utf8')),
  };

  const text = `The booking "${row.et_title}" scheduled for ${friendlyTime} has been cancelled.${reason?.trim() ? `\n\nReason: ${reason.trim()}` : ''}`;
  const brandHeaderHtml = renderBrandedEmailHeaderHtml(brand);
  const guestCancelHtml = `<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.55;color:#111">
    ${brandHeaderHtml}
    <p>The booking <strong>${escapeHtml(row.et_title)}</strong> scheduled for ${escapeHtml(friendlyTime)} has been cancelled.</p>
    ${reason?.trim() ? `<p><strong>Reason:</strong> ${escapeHtml(reason.trim())}</p>` : ''}
  </div>`;

  const guestRecipients: Array<{ name: string; address: string }> = [
    { name: row.guest_name, address: row.guest_email },
    ...additionalGuests
      .filter((addr) => addr !== normalizeAddress(row.guest_email) && addr !== normalizeAddress(row.mailbox_address))
      .map((address) => ({ name: '', address })),
  ];

  await Promise.all([
    ...guestRecipients.map((recip) =>
      sendTransactionalEmail(env, {
        mailboxId: row.mailbox_id,
        from: sender.from,
        replyTo: sender.replyTo,
        to: [recip],
        subject: `Cancelled: ${row.et_title} (${friendlyTime})`,
        text,
        html: guestCancelHtml,
        attachments: [icsAttachment],
      }),
    ),
    sendTransactionalEmail(env, {
      mailboxId: row.mailbox_id,
      from: sender.from,
      replyTo: sender.replyTo,
      to: [{ name: row.host_name, address: row.mailbox_address }],
      subject: `Cancelled: ${row.et_title} with ${row.guest_name}`,
      text,
      attachments: [icsAttachment],
    }),
  ]);

  await logActivity(env.DB, {
    userId: row.user_id,
    mailboxId: row.mailbox_id,
    eventType: 'booking.cancelled',
    title: `Booking Cancelled: ${row.et_title} with ${row.guest_name}`,
    description: `${friendlyTime}${reason?.trim() ? ` · Reason: ${reason.trim()}` : ''}`,
    actionUrl: '/calendar?tab=bookings',
  });
}

export async function cancelBookingByToken(env: Env, cancelToken: string, reason?: string, originUrl?: string): Promise<void> {
  const row = await loadBookingWithHostByToken(env.DB, cancelToken);
  if (!row) throw notFound('Booking not found.');
  await executeCancel(env, row, reason, originUrl);
}

export async function cancelBookingByHost(env: Env, user: SessionUser, bookingId: number, reason?: string, originUrl?: string): Promise<void> {
  const row = await first<JoinedBookingRow>(
    env.DB,
    `SELECT b.*,
            COALESCE(NULLIF(b.custom_title, ''), et.title, 'Meeting') AS et_title,
            COALESCE(et.slug, '') AS et_slug,
            COALESCE(et.description, '') AS et_description,
            COALESCE(b.custom_duration_minutes, et.duration_minutes, CAST(ROUND((b.end_time_utc - b.start_time_utc) / 60000.0) AS INTEGER)) AS et_duration,
            COALESCE(et.location_type, 'custom_link') AS et_location_type,
            COALESCE(NULLIF(b.custom_location, ''), et.location_value, '') AS et_location_value,
            et.sender_mode AS et_sender_mode,
            et.company_sender_prefix AS et_company_sender_prefix,
            COALESCE(b.mailbox_id, et.mailbox_id) AS mailbox_id,
            m.address AS mailbox_address,
            m.brand_label AS mailbox_brand_label,
            COALESCE(NULLIF(m.display_name, ''), u.name, u.email) AS host_name
       FROM bookings b
       LEFT JOIN booking_event_types et ON et.id = b.event_type_id
       JOIN mailboxes m ON m.id = COALESCE(b.mailbox_id, et.mailbox_id)
       JOIN users u ON u.id = b.user_id
      WHERE b.id = ? AND b.user_id = ?`,
    bookingId,
    user.id,
  );
  if (!row) throw notFound('Booking not found.');
  await executeCancel(env, row, reason, originUrl);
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
    `SELECT b.*,
            COALESCE(NULLIF(b.custom_title, ''), et.title, 'Meeting') AS et_title,
            COALESCE(et.slug, '') AS et_slug,
            COALESCE(b.custom_duration_minutes, et.duration_minutes, CAST(ROUND((b.end_time_utc - b.start_time_utc) / 60000.0) AS INTEGER)) AS et_duration,
            COALESCE(et.location_type, 'custom_link') AS et_location_type,
            COALESCE(NULLIF(b.custom_location, ''), et.location_value, '') AS et_location_value
       FROM bookings b
       LEFT JOIN booking_event_types et ON et.id = b.event_type_id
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
    additionalGuests: parseAdditionalGuestsJson(r.additional_guests),
    senderMode: normalizeSenderMode(r.sender_mode),
    companySenderPrefix: sanitizeCompanySenderPrefix(r.company_sender_prefix),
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

// ── Host "Send Booking / Invite" to Multiple Recipients ──────────────────────────────────────

export async function sendHostBookingInvite(
  env: Env,
  user: SessionUser,
  input: {
    eventTypeId: number;
    mode: 'send_link' | 'book_now';
    recipients: RecipientInput[];
    subject?: string;
    message?: string;
    startIso?: string;
    guestTimezone?: string;
    guestNotes?: string;
    senderMode?: BookingSenderMode;
    companySenderPrefix?: string;
    saveNewContacts?: boolean;
    originUrl?: string;
  },
): Promise<{
  mode: 'send_link' | 'book_now';
  bookingUrl: string;
  sentCount: number;
  failedRecipients: Array<{ email: string; error: string }>;
  booking?: BookingConfirmation;
}> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const ev = await first<ResolvedPublicEvent>(
    db,
    `SELECT et.*, m.address AS mailbox_address, m.display_name AS mailbox_display_name, m.brand_label AS mailbox_brand_label,
            COALESCE(NULLIF(m.display_name, ''), NULLIF(u.name, ''), u.email) AS host_name,
            u.name AS user_name,
            u.email AS user_email
       FROM booking_event_types et
       JOIN mailboxes m ON m.id = et.mailbox_id
       JOIN users u ON u.id = et.user_id
      WHERE et.id = ? AND et.user_id = ?`,
    input.eventTypeId,
    user.id,
  );
  if (!ev) throw notFound('Event type not found.');
  const perm = await assertMailbox(db, user, ev.mailbox_id);
  if (!perm.canSend) throw badRequest('You do not have permission to send from this mailbox.');

  const parsedRecipients = parseNamedRecipientsStrict(input.recipients, 20);
  if (!parsedRecipients.length) throw badRequest('Enter at least one valid recipient email address.');

  const crmNames = await lookupCrmFullNames(
    db,
    user.id,
    parsedRecipients.map((r) => r.email),
  );
  const recipients = parsedRecipients.map((r) => ({
    email: r.email,
    explicitName: r.name,
    resolvedName: r.name || crmNames.get(r.email) || '',
  }));

  if (input.saveNewContacts) {
    await saveNewRecipientsToCrm(
      db,
      user.id,
      recipients.map((r) => ({ email: r.email, name: r.explicitName || r.resolvedName })),
    );
  }

  const username = usernameFromEmail(ev.user_email);
  const bookingUrl = await resolveBookingUrlForEvent(env, ev.mailbox_id, username, ev.slug, settings.appUrl);

  if (input.mode === 'book_now') {
    if (!input.startIso) throw badRequest('Please choose a date and time for the confirmed invite.');
    const startTimeUtc = Date.parse(input.startIso);
    if (!Number.isFinite(startTimeUtc)) throw badRequest('Invalid start date/time.');
    const endTimeUtc = startTimeUtc + ev.duration_minutes * 60_000;
    const avail = await loadUserAvailabilityInternal(db, ev.user_id);
    const guestTz = input.guestTimezone && isValidTimezone(input.guestTimezone) ? input.guestTimezone : avail.timezone;

    const primary = recipients[0];
    const primaryRecordName =
      primary.resolvedName || primary.email.split('@')[0]?.replace(/[._-]+/g, ' ') || primary.email;
    const extraGuests = recipients.slice(1).map((r) => ({
      email: r.email,
      name: r.explicitName || undefined,
    }));

    const { booking, sentCount, failedRecipients } = await createConfirmedBookingInternal(env, ev, {
      startTimeUtc,
      endTimeUtc,
      guestName: primaryRecordName,
      primaryGreetingName: primary.explicitName,
      guestEmail: primary.email,
      guestTimezone: guestTz,
      guestNotes: input.guestNotes ?? input.message ?? '',
      additionalGuests: extraGuests,
      senderModeOverride: input.senderMode,
      companySenderPrefixOverride: input.companySenderPrefix,
      originUrl: input.originUrl,
    });

    const failedSet = new Set(failedRecipients.map((f) => f.email.toLowerCase()));
    const effectiveMode = normalizeSenderMode(input.senderMode ?? ev.sender_mode);
    const effectivePrefix = sanitizeCompanySenderPrefix(input.companySenderPrefix ?? ev.company_sender_prefix);
    for (const recip of recipients) {
      if (failedSet.has(recip.email.toLowerCase())) continue;
      await recordSentBookingInvite(db, {
        userId: user.id,
        mailboxId: ev.mailbox_id,
        recipientEmail: recip.email,
        recipientName: recip.resolvedName,
        inviteType: 'direct_invite',
        eventTitle: ev.title,
        eventTypeId: ev.id,
        bookingId: booking.id,
        senderMode: effectiveMode,
        companySenderPrefix: effectivePrefix,
        meetingStartUtc: new Date(startTimeUtc).toISOString(),
        meetingEndUtc: new Date(endTimeUtc).toISOString(),
        locationValue: ev.location_value,
        customMessage: (input.guestNotes ?? input.message ?? '').trim().slice(0, 2000) || null,
      });
    }

    return {
      mode: 'book_now',
      bookingUrl,
      sentCount,
      failedRecipients,
      booking,
    };
  }

  // Mode: 'send_link' — send a personalized formatted invitation with clickable booking link to every recipient.
  const brand = await resolveDomainBrandForMailbox(db, ev.mailbox_id, {
    appUrl: settings.appUrl,
    originUrl: input.originUrl,
    fallbackInstanceName: settings.instanceName,
  });
  const effectiveSenderMode = normalizeSenderMode(input.senderMode ?? ev.sender_mode);
  const effectiveCompanyPrefix = sanitizeCompanySenderPrefix(input.companySenderPrefix ?? ev.company_sender_prefix);
  const sender = resolveBookingSenderIdentity({
    senderMode: effectiveSenderMode,
    companySenderPrefix: effectiveCompanyPrefix,
    hostName: ev.host_name,
    mailboxAddress: ev.mailbox_address,
    mailboxBrandLabel: ev.mailbox_brand_label,
    brandCompanyName: brand.companyName,
    brandHasCustomBrand: brand.hasCustomBrand,
  });
  const inviterDisplayName = formatHostBodyName(ev.mailbox_display_name, ev.user_name, ev.mailbox_address);
  const brandHeaderHtml = renderBrandedEmailHeaderHtml(brand);
  const locationDisplay = formatLocationDisplay(ev.location_type, ev.location_value);
  const personalNote = (input.message ?? '').trim().slice(0, 2000);
  const eventDescriptionPlain = descriptionHtmlToPlainText(ev.description);
  const eventDescriptionEmailHtml = await renderBookingDescriptionEmailHtml(ev.description);
  const customSubjectClean = (input.subject ?? '').trim().slice(0, 160);
  const subject = customSubjectClean || `Book a time: ${ev.title} (${ev.duration_minutes} min)`;

  const results = await Promise.all(
    recipients.map(async (recip) => {
      const greeting = formatPersonalGreeting(recip.resolvedName);
      const text = [
        greeting,
        '',
        `${inviterDisplayName} invited you to schedule "${ev.title}" (${ev.duration_minutes} min).`,
        personalNote ? `\n${personalNote}` : '',
        eventDescriptionPlain ? `\n${eventDescriptionPlain}` : '',
        '',
        `Location: ${locationDisplay}`,
        `Choose a time here: ${bookingUrl}`,
      ]
        .filter((line, i, arr) => line !== '' || arr[i - 1] !== '')
        .join('\n');

      const html = `<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.55;color:#111">
    ${brandHeaderHtml}
    <p>${escapeHtml(greeting)}</p>
    <p><strong>${escapeHtml(inviterDisplayName)}</strong> invited you to schedule <strong>${escapeHtml(ev.title)}</strong> (${ev.duration_minutes} min).</p>
    ${personalNote ? `<blockquote style="border-left:3px solid #d1d5db;margin:12px 0;padding:4px 12px;color:#374151">${escapeHtml(personalNote)}</blockquote>` : ''}
    ${eventDescriptionEmailHtml ? `<div style="margin:12px 0;padding:12px 14px;border-radius:8px;background:#f8f9fb;border:1px solid #e5e7eb;color:#374151;font-size:14px;line-height:1.55">${eventDescriptionEmailHtml}</div>` : ''}
    <p><strong>Duration:</strong> ${ev.duration_minutes} minutes<br/><strong>Location:</strong> ${escapeHtml(locationDisplay)}</p>
    <p style="margin:18px 0">
      <a href="${escapeHtml(bookingUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;background:#4f46e5;color:#ffffff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px">Book a Time</a>
    </p>
    <p style="font-size:12px;color:#555;word-break:break-all">Or open: <a href="${escapeHtml(bookingUrl)}" style="color:#4f46e5">${escapeHtml(bookingUrl)}</a></p>
  </div>`;

      const res = await sendTransactionalEmail(env, {
        mailboxId: ev.mailbox_id,
        from: sender.from,
        replyTo: sender.replyTo,
        to: [{ name: recip.resolvedName, address: recip.email }],
        subject,
        text,
        html,
      });
      if (res.sent) {
        await recordSentBookingInvite(db, {
          userId: user.id,
          mailboxId: ev.mailbox_id,
          recipientEmail: recip.email,
          recipientName: recip.resolvedName,
          inviteType: 'booking_link',
          eventTitle: ev.title,
          eventTypeId: ev.id,
          bookingId: null,
          senderMode: effectiveSenderMode,
          companySenderPrefix: effectiveCompanyPrefix,
          meetingStartUtc: null,
          meetingEndUtc: null,
          locationValue: ev.location_value,
          customSubject: customSubjectClean || null,
          customMessage: personalNote || null,
        });
      }
      return { email: recip.email, sent: res.sent, error: res.error };
    }),
  );

  const sentCount = results.filter((r) => r.sent).length;
  const failedRecipients = results
    .filter((r) => !r.sent)
    .map((r) => ({ email: r.email, error: r.error || 'Sending provider rejected or skipped delivery.' }));

  await logActivity(db, {
    userId: user.id,
    mailboxId: ev.mailbox_id,
    eventType: 'booking.created',
    title: `Booking Link Sent: ${ev.title}`,
    description: `Sent to ${sentCount}/${recipients.length} recipient${recipients.length === 1 ? '' : 's'} (${recipients
      .slice(0, 3)
      .map((r) => r.email)
      .join(', ')}${recipients.length > 3 ? '…' : ''})`,
    actionUrl: '/calendar',
  });

  return { mode: 'send_link', bookingUrl, sentCount, failedRecipients };
}

function inferDirectLocationType(rawLocation: string): BookingLocationType {
  const trimmed = rawLocation.trim();
  if (!trimmed) return 'custom_link';
  if (/^https?:\/\//i.test(trimmed)) return 'custom_link';
  if (/^[+\d().\s-]{7,}$/.test(trimmed)) return 'phone';
  return 'in_person';
}

// ── Host Direct Calendar Invite (POST /api/bookings/direct-invite) ───────────────────────────
// Skips the booking link: creates an individual confirmed booking record + unique cancel_token +
// private RFC 5545 METHOD:REQUEST .ics invite per recipient, emailing each recipient individually
// via `To: <recipient_email>` (never exposing other recipients in To/CC/BCC or .ics ATTENDEEs).
export async function sendDirectCalendarInvite(
  env: Env,
  user: SessionUser,
  input: {
    mailboxId?: number | null;
    eventTypeId?: number | null;
    title: string;
    date?: string;
    startTime?: string;
    startIso?: string;
    timezone?: string;
    durationMinutes: number;
    location?: string;
    recipients: RecipientInput[];
    notes?: string;
    senderMode?: BookingSenderMode;
    companySenderPrefix?: string;
    saveNewContacts?: boolean;
    originUrl?: string;
  },
): Promise<{
  sentCount: number;
  totalRecipients: number;
  failedRecipients: Array<{ email: string; error: string }>;
  booking: BookingConfirmation;
  bookings: BookingConfirmation[];
}> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const title = input.title.trim().slice(0, 160);
  if (!title) throw badRequest('Meeting title is required.');

  const durationMinutes = Math.round(input.durationMinutes);
  if (!Number.isFinite(durationMinutes) || durationMinutes < 5 || durationMinutes > 480) {
    throw badRequest('Duration must be between 5 and 480 minutes.');
  }

  // Optional Event Type reference (used only as quick-fill context / mailbox fallback, strictly owned by user.id).
  let linkedEvent: EventTypeRow | null = null;
  if (input.eventTypeId) {
    linkedEvent = await first<EventTypeRow>(
      db,
      'SELECT * FROM booking_event_types WHERE id = ? AND user_id = ?',
      input.eventTypeId,
      user.id,
    );
    if (!linkedEvent) throw notFound('Event type not found.');
  }

  // Resolve and strictly authorize sending mailbox for the authenticated user.
  let targetMailboxId = input.mailboxId ?? linkedEvent?.mailbox_id ?? null;
  if (!targetMailboxId) {
    const accessible = await accessibleMailboxes(db, user);
    targetMailboxId = accessible.find((m) => m.canSend)?.mailboxId ?? null;
  }
  if (!targetMailboxId) throw badRequest('You need a sendable mailbox before sending calendar invites.');
  const perm = await assertMailbox(db, user, targetMailboxId);
  if (!perm.canSend) throw badRequest('You do not have permission to send from this mailbox.');

  const mailboxRow = await first<{
    id: number;
    address: string;
    display_name: string | null;
    brand_label: string | null;
  }>(
    db,
    'SELECT id, address, display_name, brand_label FROM mailboxes WHERE id = ?',
    targetMailboxId,
  );
  if (!mailboxRow) throw notFound('Mailbox not found.');

  const parsedRecipients = parseNamedRecipientsStrict(input.recipients, 20);
  if (!parsedRecipients.length) throw badRequest('Add at least one valid recipient email address.');

  const avail = await loadUserAvailabilityInternal(db, user.id);
  const effectiveTz = input.timezone && isValidTimezone(input.timezone) ? input.timezone : avail.timezone;

  let startTimeUtc: number;
  if (input.date && input.startTime) {
    const minutes = parseHhMm(input.startTime);
    startTimeUtc = zonedMinutesToUtc(input.date.trim(), minutes, effectiveTz);
  } else if (input.startIso) {
    startTimeUtc = Date.parse(input.startIso);
  } else {
    throw badRequest('Please choose a date and start time.');
  }
  if (!Number.isFinite(startTimeUtc)) throw badRequest('Invalid date or start time.');
  const endTimeUtc = startTimeUtc + durationMinutes * 60_000;

  const crmNames = await lookupCrmFullNames(
    db,
    user.id,
    parsedRecipients.map((r) => r.email),
  );
  const recipients = parsedRecipients.map((r) => ({
    email: r.email,
    explicitName: r.name,
    resolvedName: r.name || crmNames.get(r.email) || '',
  }));

  if (input.saveNewContacts) {
    await saveNewRecipientsToCrm(
      db,
      user.id,
      recipients.map((r) => ({ email: r.email, name: r.explicitName || r.resolvedName })),
    );
  }

  const locationValue = (input.location ?? '').trim().slice(0, 500);
  const locationType = inferDirectLocationType(locationValue);
  const hostDisplayName = (mailboxRow.display_name ?? '').trim() || user.name || mailboxRow.address;
  const effectiveSenderMode = normalizeSenderMode(input.senderMode ?? linkedEvent?.sender_mode);
  const effectiveCompanyPrefix = sanitizeCompanySenderPrefix(
    input.companySenderPrefix ?? linkedEvent?.company_sender_prefix,
  );

  const syntheticEvent: Omit<ResolvedPublicEvent, 'id'> & { id: number | null } = {
    id: null,
    user_id: user.id,
    mailbox_id: mailboxRow.id,
    slug: '',
    title,
    description: '',
    duration_minutes: durationMinutes,
    location_type: locationType,
    location_value: locationValue,
    is_active: 1,
    attachments_json: '[]',
    linked_signature_template_id: null,
    sender_mode: effectiveSenderMode,
    company_sender_prefix: effectiveCompanyPrefix,
    created_at: Date.now(),
    mailbox_address: mailboxRow.address,
    mailbox_display_name: mailboxRow.display_name,
    mailbox_brand_label: mailboxRow.brand_label,
    host_name: hostDisplayName,
    user_name: user.name,
    user_email: user.email,
  };

  // Dispatch an individual booking + private .ics + individual `To:` email for each recipient.
  const bookings: BookingConfirmation[] = [];
  let sentCount = 0;
  const failedRecipients: Array<{ email: string; error: string }> = [];

  for (const recip of recipients) {
    const recordName =
      recip.resolvedName || recip.email.split('@')[0]?.replace(/[._-]+/g, ' ') || recip.email;
    const perRecipient = await createConfirmedBookingInternal(env, syntheticEvent, {
      startTimeUtc,
      endTimeUtc,
      guestName: recordName,
      primaryGreetingName: recip.explicitName,
      guestEmail: recip.email,
      guestTimezone: effectiveTz,
      guestNotes: input.notes ?? '',
      additionalGuests: [],
      senderModeOverride: effectiveSenderMode,
      companySenderPrefixOverride: effectiveCompanyPrefix,
      originUrl: input.originUrl,
      isDirectInvite: true,
      customTitle: title,
      customLocation: locationValue,
      customDurationMinutes: durationMinutes,
      skipHostEmail: true,
      skipActivityLog: true,
    });
    bookings.push(perRecipient.booking);
    sentCount += perRecipient.sentCount;
    failedRecipients.push(...perRecipient.failedRecipients);
    if (perRecipient.sentCount > 0) {
      await recordSentBookingInvite(db, {
        userId: user.id,
        mailboxId: mailboxRow.id,
        recipientEmail: recip.email,
        recipientName: recip.resolvedName,
        inviteType: 'direct_invite',
        eventTitle: title,
        eventTypeId: linkedEvent?.id ?? null,
        bookingId: perRecipient.booking.id,
        senderMode: effectiveSenderMode,
        companySenderPrefix: effectiveCompanyPrefix,
        meetingStartUtc: new Date(startTimeUtc).toISOString(),
        meetingEndUtc: new Date(endTimeUtc).toISOString(),
        locationValue,
        customMessage: (input.notes ?? '').trim().slice(0, 2000) || null,
      });
    }
  }

  // Send a single summary calendar copy (.ics) to the host mailbox and log one activity item.
  const primaryBooking = bookings[0];
  const brand = await resolveDomainBrandForMailbox(db, mailboxRow.id, {
    appUrl: settings.appUrl,
    originUrl: input.originUrl,
    fallbackInstanceName: settings.instanceName,
  });
  const sender = resolveBookingSenderIdentity({
    senderMode: effectiveSenderMode,
    companySenderPrefix: effectiveCompanyPrefix,
    hostName: hostDisplayName,
    mailboxAddress: mailboxRow.address,
    mailboxBrandLabel: mailboxRow.brand_label,
    brandCompanyName: brand.companyName,
    brandHasCustomBrand: brand.hasCustomBrand,
  });
  const friendlyHost = formatFriendlyRange(startTimeUtc, endTimeUtc, avail.timezone);
  const locationDisplay = formatLocationDisplay(locationType, locationValue);
  const notesClean = (input.notes ?? '').trim().slice(0, 2000);
  const recipientSummary = recipients
    .map((r) => (r.resolvedName ? `${r.resolvedName} <${r.email}>` : r.email))
    .join(', ');

  const hostIcs = buildIcsInvite({
    uid: bookingUid(primaryBooking.id, mailboxRow.address),
    method: 'REQUEST',
    sequence: 0,
    startTimeUtc,
    endTimeUtc,
    summary: title,
    description: [
      `Event: ${title}`,
      `Host: ${hostDisplayName} <${mailboxRow.address}>`,
      `Recipients: ${recipientSummary}`,
      `Location: ${locationDisplay}`,
      notesClean ? `Notes: ${notesClean}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    location: locationDisplay,
    organizerName: sender.organizerName,
    organizerEmail: sender.organizerEmail,
    attendeeName: hostDisplayName,
    attendeeEmail: mailboxRow.address,
    additionalAttendees: [],
  });

  const hostSubject =
    recipients.length === 1
      ? `Calendar Invite Sent: ${title} with ${primaryBooking.guestName}`
      : `Calendar Invite Sent: ${title} (${recipients.length} recipients)`;
  const hostText = [
    `Calendar invite sent: ${title}`,
    '',
    `Recipients (${recipients.length}): ${recipientSummary}`,
    `When: ${friendlyHost}`,
    `Where: ${locationDisplay}`,
    notesClean ? `Notes: ${notesClean}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  await sendTransactionalEmail(env, {
    mailboxId: mailboxRow.id,
    from: sender.from,
    replyTo: sender.replyTo,
    to: [{ name: hostDisplayName, address: mailboxRow.address }],
    subject: hostSubject,
    text: hostText,
    attachments: [
      {
        filename: 'invite.ics',
        contentType: 'text/calendar; charset=utf-8; method=REQUEST',
        content: new Uint8Array(Buffer.from(hostIcs, 'utf8')),
      },
    ],
  });

  await logActivity(db, {
    userId: user.id,
    mailboxId: mailboxRow.id,
    eventType: 'booking.created',
    title:
      recipients.length === 1
        ? `Calendar Invite: ${title} with ${primaryBooking.guestName}`
        : `Calendar Invite: ${title} (${recipients.length} recipients)`,
    description: `${friendlyHost} · ${recipients
      .slice(0, 3)
      .map((r) => r.email)
      .join(', ')}${recipients.length > 3 ? '…' : ''}`,
    actionUrl: '/calendar?tab=bookings',
  });

  return {
    sentCount,
    totalRecipients: recipients.length,
    failedRecipients,
    booking: primaryBooking,
    bookings,
  };
}

// ── Booking Invite Logs & One-Click Resend (POST /api/bookings/invites/:id/resend) ───────────

interface BookingInviteLogRow {
  id: string;
  user_id: string;
  mailbox_id: string;
  recipient_email: string;
  recipient_name: string | null;
  invite_type: 'booking_link' | 'direct_invite';
  event_title: string;
  event_type_id: string | null;
  booking_id: string | null;
  sender_mode: string | null;
  company_sender_prefix: string | null;
  meeting_start_utc: string | null;
  meeting_end_utc: string | null;
  location_value: string | null;
  custom_subject: string | null;
  custom_message: string | null;
  sent_count: number;
  last_sent_at: string;
}

export interface SentBookingInviteItem {
  id: string;
  mailboxId: number;
  recipientEmail: string;
  recipientName: string;
  inviteType: 'booking_link' | 'direct_invite';
  eventTitle: string;
  eventTypeId: number | null;
  bookingId: number | null;
  senderMode: BookingSenderMode;
  meetingStartUtc: string | null;
  meetingEndUtc: string | null;
  locationValue: string;
  sentCount: number;
  lastSentAt: string;
}

function rowToSentInvite(r: BookingInviteLogRow): SentBookingInviteItem {
  return {
    id: r.id,
    mailboxId: Number(r.mailbox_id) || 0,
    recipientEmail: r.recipient_email,
    recipientName: r.recipient_name ?? '',
    inviteType: r.invite_type === 'direct_invite' ? 'direct_invite' : 'booking_link',
    eventTitle: r.event_title,
    eventTypeId: r.event_type_id ? Number(r.event_type_id) || null : null,
    bookingId: r.booking_id ? Number(r.booking_id) || null : null,
    senderMode: r.sender_mode === 'company' ? 'company' : 'user',
    meetingStartUtc: r.meeting_start_utc ?? null,
    meetingEndUtc: r.meeting_end_utc ?? null,
    locationValue: r.location_value ?? '',
    sentCount: Number(r.sent_count) || 1,
    lastSentAt: r.last_sent_at,
  };
}

export async function recordSentBookingInvite(
  db: D1Database,
  payload: {
    userId: number;
    mailboxId: number;
    recipientEmail: string;
    recipientName?: string | null;
    inviteType: 'booking_link' | 'direct_invite';
    eventTitle: string;
    eventTypeId?: number | null;
    bookingId?: number | null;
    senderMode?: BookingSenderMode;
    companySenderPrefix?: string | null;
    meetingStartUtc?: string | null;
    meetingEndUtc?: string | null;
    locationValue?: string | null;
    customSubject?: string | null;
    customMessage?: string | null;
  },
): Promise<void> {
  const normalizedEmail = payload.recipientEmail.trim().toLowerCase();
  if (!normalizedEmail) return;
  const uid = String(payload.userId);
  const mid = String(payload.mailboxId);
  const nowIso = new Date().toISOString();
  const cleanName = (payload.recipientName ?? '').trim().slice(0, 120) || null;
  const eventTypeIdStr = payload.eventTypeId ? String(payload.eventTypeId) : null;
  const bookingIdStr = payload.bookingId ? String(payload.bookingId) : null;
  const senderMode = normalizeSenderMode(payload.senderMode);
  const companyPrefix = payload.companySenderPrefix ? sanitizeCompanySenderPrefix(payload.companySenderPrefix) : null;

  try {
    let existing: { id: string } | null = null;
    if (payload.inviteType === 'booking_link' && eventTypeIdStr) {
      existing = await first<{ id: string }>(
        db,
        `SELECT id FROM booking_invite_logs
          WHERE user_id = ? AND recipient_email = ? AND invite_type = 'booking_link'
            AND mailbox_id = ? AND event_type_id = ?
          ORDER BY last_sent_at DESC
          LIMIT 1`,
        uid,
        normalizedEmail,
        mid,
        eventTypeIdStr,
      );
    } else if (payload.inviteType === 'direct_invite' && bookingIdStr) {
      existing = await first<{ id: string }>(
        db,
        `SELECT id FROM booking_invite_logs
          WHERE user_id = ? AND recipient_email = ? AND booking_id = ?
          LIMIT 1`,
        uid,
        normalizedEmail,
        bookingIdStr,
      );
    }

    if (existing) {
      await run(
        db,
        `UPDATE booking_invite_logs
            SET recipient_name = COALESCE(?, recipient_name),
                event_title = ?,
                sender_mode = ?,
                company_sender_prefix = ?,
                location_value = ?,
                custom_subject = COALESCE(?, custom_subject),
                custom_message = COALESCE(?, custom_message),
                sent_count = sent_count + 1,
                last_sent_at = ?
          WHERE id = ? AND user_id = ?`,
        cleanName,
        payload.eventTitle.trim().slice(0, 160),
        senderMode,
        companyPrefix,
        (payload.locationValue ?? '').trim().slice(0, 500) || null,
        payload.customSubject ?? null,
        payload.customMessage ?? null,
        nowIso,
        existing.id,
        uid,
      );
    } else {
      await run(
        db,
        `INSERT INTO booking_invite_logs (
          id, user_id, mailbox_id, recipient_email, recipient_name, invite_type,
          event_title, event_type_id, booking_id, sender_mode, company_sender_prefix,
          meeting_start_utc, meeting_end_utc, location_value, custom_subject, custom_message,
          sent_count, last_sent_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        crypto.randomUUID(),
        uid,
        mid,
        normalizedEmail,
        cleanName,
        payload.inviteType,
        payload.eventTitle.trim().slice(0, 160),
        eventTypeIdStr,
        bookingIdStr,
        senderMode,
        companyPrefix,
        payload.meetingStartUtc ?? null,
        payload.meetingEndUtc ?? null,
        (payload.locationValue ?? '').trim().slice(0, 500) || null,
        payload.customSubject ?? null,
        payload.customMessage ?? null,
        nowIso,
      );
    }
  } catch {
    // Never break outbound booking/invite delivery if invite log write fails.
  }
}

export async function resendBookingInvite(
  env: Env,
  user: SessionUser,
  inviteId: string,
  originUrl?: string,
): Promise<{ ok: true; invite: SentBookingInviteItem }> {
  const db = env.DB;
  const uid = String(user.id);
  const row = await first<BookingInviteLogRow>(
    db,
    'SELECT * FROM booking_invite_logs WHERE id = ? AND user_id = ?',
    inviteId,
    uid,
  );
  if (!row) throw notFound('Sent invite not found.');

  const mailboxId = Number(row.mailbox_id);
  if (!Number.isFinite(mailboxId) || mailboxId <= 0) {
    throw badRequest('Original sending mailbox is no longer valid.');
  }
  const perm = await assertMailbox(db, user, mailboxId);
  if (!perm.canSend) throw badRequest('You do not have permission to send from this mailbox.');

  const settings = await loadSettings(db);
  const crmName = await lookupCrmContactNameForUser(db, user.id, row.recipient_email);
  const recipientName = (row.recipient_name ?? '').trim() || crmName || '';
  const greeting = formatPersonalGreeting(recipientName);
  const senderMode = normalizeSenderMode(row.sender_mode);
  const companySenderPrefix = sanitizeCompanySenderPrefix(row.company_sender_prefix);

  if (row.invite_type === 'booking_link') {
    const eventTypeId = row.event_type_id ? Number(row.event_type_id) : 0;
    if (!eventTypeId) throw badRequest('This booking link invite is missing its original Event Type.');
    const ev = await first<ResolvedPublicEvent>(
      db,
      `SELECT et.*, m.address AS mailbox_address, m.display_name AS mailbox_display_name, m.brand_label AS mailbox_brand_label,
              COALESCE(NULLIF(m.display_name, ''), NULLIF(u.name, ''), u.email) AS host_name,
              u.name AS user_name,
              u.email AS user_email
         FROM booking_event_types et
         JOIN mailboxes m ON m.id = et.mailbox_id
         JOIN users u ON u.id = et.user_id
        WHERE et.id = ? AND et.user_id = ?`,
      eventTypeId,
      user.id,
    );
    if (!ev) throw notFound('The original Event Type no longer exists.');

    const bookingUrl = await resolveBookingUrlForEvent(
      env,
      ev.mailbox_id,
      usernameFromEmail(ev.user_email),
      ev.slug,
      settings.appUrl,
    );
    const brand = await resolveDomainBrandForMailbox(db, ev.mailbox_id, {
      appUrl: settings.appUrl,
      originUrl,
      fallbackInstanceName: settings.instanceName,
    });
    const sender = resolveBookingSenderIdentity({
      senderMode,
      companySenderPrefix: row.company_sender_prefix ?? ev.company_sender_prefix,
      hostName: ev.host_name,
      mailboxAddress: ev.mailbox_address,
      mailboxBrandLabel: ev.mailbox_brand_label,
      brandCompanyName: brand.companyName,
      brandHasCustomBrand: brand.hasCustomBrand,
    });
    const inviterDisplayName = formatHostBodyName(ev.mailbox_display_name, ev.user_name, ev.mailbox_address);
    const brandHeaderHtml = renderBrandedEmailHeaderHtml(brand);
    const locationDisplay = formatLocationDisplay(ev.location_type, ev.location_value);
    const personalNote = (row.custom_message ?? '').trim().slice(0, 2000);
    const eventDescriptionPlain = descriptionHtmlToPlainText(ev.description);
    const eventDescriptionEmailHtml = await renderBookingDescriptionEmailHtml(ev.description);
    const subject = (row.custom_subject ?? '').trim() || `Book a time: ${ev.title} (${ev.duration_minutes} min)`;

    const text = [
      greeting,
      '',
      `${inviterDisplayName} invited you to schedule "${ev.title}" (${ev.duration_minutes} min).`,
      personalNote ? `\n${personalNote}` : '',
      eventDescriptionPlain ? `\n${eventDescriptionPlain}` : '',
      '',
      `Location: ${locationDisplay}`,
      `Choose a time here: ${bookingUrl}`,
    ]
      .filter((line, i, arr) => line !== '' || arr[i - 1] !== '')
      .join('\n');

    const html = `<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.55;color:#111">
    ${brandHeaderHtml}
    <p>${escapeHtml(greeting)}</p>
    <p><strong>${escapeHtml(inviterDisplayName)}</strong> invited you to schedule <strong>${escapeHtml(ev.title)}</strong> (${ev.duration_minutes} min).</p>
    ${personalNote ? `<blockquote style="border-left:3px solid #d1d5db;margin:12px 0;padding:4px 12px;color:#374151">${escapeHtml(personalNote)}</blockquote>` : ''}
    ${eventDescriptionEmailHtml ? `<div style="margin:12px 0;padding:12px 14px;border-radius:8px;background:#f8f9fb;border:1px solid #e5e7eb;color:#374151;font-size:14px;line-height:1.55">${eventDescriptionEmailHtml}</div>` : ''}
    <p><strong>Duration:</strong> ${ev.duration_minutes} minutes<br/><strong>Location:</strong> ${escapeHtml(locationDisplay)}</p>
    <p style="margin:18px 0">
      <a href="${escapeHtml(bookingUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;background:#4f46e5;color:#ffffff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px">Book a Time</a>
    </p>
    <p style="font-size:12px;color:#555;word-break:break-all">Or open: <a href="${escapeHtml(bookingUrl)}" style="color:#4f46e5">${escapeHtml(bookingUrl)}</a></p>
  </div>`;

    const res = await sendTransactionalEmail(env, {
      mailboxId: ev.mailbox_id,
      from: sender.from,
      replyTo: sender.replyTo,
      to: [{ name: recipientName, address: row.recipient_email }],
      subject,
      text,
      html,
    });
    if (!res.sent) {
      throw badRequest(res.error || 'Sending provider rejected or skipped delivery.');
    }
  } else {
    // Resend direct calendar invite (.ics METHOD:REQUEST) strictly to this single recipient.
    const mailboxRow = await first<{
      id: number;
      address: string;
      display_name: string | null;
      brand_label: string | null;
    }>(
      db,
      'SELECT id, address, display_name, brand_label FROM mailboxes WHERE id = ?',
      mailboxId,
    );
    if (!mailboxRow) throw notFound('Original sending mailbox not found.');

    const linkedBooking = row.booking_id
      ? await first<{
          id: number;
          custom_title: string | null;
          custom_location: string | null;
          guest_notes: string;
          guest_timezone: string;
          start_time_utc: number;
          end_time_utc: number;
          cancel_token: string;
          status: string;
        }>(
          db,
          'SELECT id, custom_title, custom_location, guest_notes, guest_timezone, start_time_utc, end_time_utc, cancel_token, status FROM bookings WHERE id = ? AND user_id = ?',
          Number(row.booking_id),
          user.id,
        )
      : null;

    if (linkedBooking && linkedBooking.status === 'cancelled') {
      throw badRequest('This booking was cancelled and cannot be resent.');
    }

    const startTimeUtc =
      linkedBooking?.start_time_utc ??
      (row.meeting_start_utc ? Date.parse(row.meeting_start_utc) : NaN);
    const endTimeUtc =
      linkedBooking?.end_time_utc ??
      (row.meeting_end_utc ? Date.parse(row.meeting_end_utc) : startTimeUtc + 30 * 60_000);
    if (!Number.isFinite(startTimeUtc) || !Number.isFinite(endTimeUtc)) {
      throw badRequest('Original meeting time is unavailable for this invite.');
    }

    const avail = await loadUserAvailabilityInternal(db, user.id);
    const guestTz = linkedBooking?.guest_timezone && isValidTimezone(linkedBooking.guest_timezone)
      ? linkedBooking.guest_timezone
      : avail.timezone;
    const title = (linkedBooking?.custom_title ?? '').trim() || row.event_title;
    const locationRaw = (linkedBooking?.custom_location ?? row.location_value ?? '').trim();
    const locationType = inferDirectLocationType(locationRaw);
    const locationDisplay = formatLocationDisplay(locationType, locationRaw);
    const guestNotes = (linkedBooking?.guest_notes ?? row.custom_message ?? '').trim();

    const brand = await resolveDomainBrandForMailbox(db, mailboxRow.id, {
      appUrl: settings.appUrl,
      originUrl,
      fallbackInstanceName: settings.instanceName,
    });
    const hostDisplayName = (mailboxRow.display_name ?? '').trim() || user.name || mailboxRow.address;
    const inviterDisplayName = formatHostBodyName(mailboxRow.display_name, user.name, mailboxRow.address);
    const sender = resolveBookingSenderIdentity({
      senderMode,
      companySenderPrefix,
      hostName: hostDisplayName,
      mailboxAddress: mailboxRow.address,
      mailboxBrandLabel: mailboxRow.brand_label,
      brandCompanyName: brand.companyName,
      brandHasCustomBrand: brand.hasCustomBrand,
    });

    const friendlyGuest = formatFriendlyRange(startTimeUtc, endTimeUtc, guestTz);
    const cancelUrl = linkedBooking?.cancel_token
      ? publicCancelUrl(brand.publicBaseUrl ?? settings.appUrl, linkedBooking.cancel_token)
      : '';
    const icsDescription = [
      `Event: ${title}`,
      `Host: ${hostDisplayName} <${mailboxRow.address}>`,
      `Location: ${locationDisplay}`,
      guestNotes ? `Notes: ${guestNotes}` : '',
      cancelUrl ? `Cancel or reschedule: ${cancelUrl}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const ics = buildIcsInvite({
      uid: bookingUid(linkedBooking?.id ?? Date.now(), mailboxRow.address),
      method: 'REQUEST',
      sequence: Number(row.sent_count) || 1,
      startTimeUtc,
      endTimeUtc,
      summary: title,
      description: icsDescription,
      location: locationDisplay,
      organizerName: sender.organizerName,
      organizerEmail: sender.organizerEmail,
      attendeeName: recipientName || row.recipient_email,
      attendeeEmail: row.recipient_email,
      additionalAttendees: sender.includeHostAsAttendee
        ? [{ name: hostDisplayName, email: mailboxRow.address, partstat: 'ACCEPTED' }]
        : [],
    });

    const brandHeaderHtml = renderBrandedEmailHeaderHtml(brand);
    const text = [
      greeting,
      '',
      `${inviterDisplayName} invited you to "${title}".`,
      '',
      `When: ${friendlyGuest}`,
      `Where: ${locationDisplay}`,
      guestNotes ? `Notes: ${guestNotes}` : '',
      '',
      'A calendar invite (.ics) is attached to this email.',
      cancelUrl ? `Need to cancel? ${cancelUrl}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const html = `<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.55;color:#111">
    ${brandHeaderHtml}
    <p>${escapeHtml(greeting)}</p>
    <p><strong>${escapeHtml(inviterDisplayName)}</strong> invited you to <strong>${escapeHtml(title)}</strong>.</p>
    <p><strong>When:</strong> ${escapeHtml(friendlyGuest)}<br/><strong>Where:</strong> ${escapeHtml(locationDisplay)}</p>
    ${guestNotes ? `<p><strong>Notes:</strong> ${escapeHtml(guestNotes)}</p>` : ''}
    <p style="font-size:13px;color:#444">A calendar invite (<code>invite.ics</code>) is attached to this email.</p>
    ${cancelUrl ? `<p style="font-size:12px;color:#555">Need to cancel? <a href="${escapeHtml(cancelUrl)}" style="color:#4f46e5;text-decoration:underline">${escapeHtml(cancelUrl)}</a></p>` : ''}
  </div>`;

    const res = await sendTransactionalEmail(env, {
      mailboxId: mailboxRow.id,
      from: sender.from,
      replyTo: sender.replyTo,
      to: [{ name: recipientName, address: row.recipient_email }],
      subject: `Invitation: ${title} (${friendlyGuest})`,
      text,
      html,
      attachments: [
        {
          filename: 'invite.ics',
          contentType: 'text/calendar; charset=utf-8; method=REQUEST',
          content: new Uint8Array(Buffer.from(ics, 'utf8')),
        },
      ],
    });
    if (!res.sent) {
      throw badRequest(res.error || 'Sending provider rejected or skipped delivery.');
    }
  }

  const nowIso = new Date().toISOString();
  const nextCount = (Number(row.sent_count) || 1) + 1;
  await run(
    db,
    `UPDATE booking_invite_logs
        SET sent_count = ?,
            last_sent_at = ?,
            recipient_name = COALESCE(NULLIF(?, ''), recipient_name)
      WHERE id = ? AND user_id = ?`,
    nextCount,
    nowIso,
    recipientName,
    row.id,
    uid,
  );

  await logActivity(db, {
    userId: user.id,
    mailboxId,
    eventType: 'booking.created',
    title: `Invite Resent: ${row.event_title}`,
    description: `Resent ${row.invite_type === 'direct_invite' ? 'calendar invite' : 'booking link'} to ${recipientName ? `${recipientName} (${row.recipient_email})` : row.recipient_email} · ${nextCount}x`,
    actionUrl: row.invite_type === 'direct_invite' ? '/calendar?tab=bookings' : '/calendar',
  });

  const updated = await first<BookingInviteLogRow>(
    db,
    'SELECT * FROM booking_invite_logs WHERE id = ? AND user_id = ?',
    row.id,
    uid,
  );
  return {
    ok: true,
    invite: rowToSentInvite(
      updated ?? { ...row, sent_count: nextCount, last_sent_at: nowIso, recipient_name: recipientName || row.recipient_name },
    ),
  };
}

// ── Custom bookings.<domain> Subdomain Directory & Domain-Slug Resolvers ─────────────────────

export async function getPublicBookingDirectory(env: Env, domainName: string): Promise<PublicBookingDirectory> {
  const cleanDomain = domainName.trim().toLowerCase();
  if (!cleanDomain) throw notFound('Booking portal not found.');
  const settings = await loadSettings(env.DB);

  const domainRow = await first<{ id: number; name: string }>(
    env.DB,
    'SELECT id, name FROM domains WHERE LOWER(name) = LOWER(?)',
    cleanDomain,
  );
  if (!domainRow) throw notFound(`No booking portal configured for ${cleanDomain}.`);

  const rows = await all<ResolvedPublicEvent & { brand_label?: string | null }>(
    env.DB,
    `SELECT et.*, m.address AS mailbox_address, m.brand_label,
            m.booking_tracking_script AS mailbox_tracking_script,
            COALESCE(NULLIF(m.display_name, ''), u.name, u.email) AS host_name,
            u.email AS user_email
       FROM booking_event_types et
       JOIN mailboxes m ON m.id = et.mailbox_id
       JOIN users u ON u.id = et.user_id
      WHERE m.domain_id = ? AND et.is_active = 1 AND u.status = 'active'
      ORDER BY et.created_at DESC`,
    domainRow.id,
  );

  let brandName = domainRow.name;
  let brandLogoUrl: string | null = null;
  let directoryTrackingScript: string | null = null;
  if (rows.length > 0) {
    const brand = await resolveDomainBrandForMailbox(env.DB, rows[0].mailbox_id, {
      appUrl: settings.appUrl,
      fallbackInstanceName: domainRow.name,
    });
    brandName = brand.companyName;
    brandLogoUrl = brand.logoPath;
    directoryTrackingScript =
      rows.map((r) => (r.mailbox_tracking_script ?? '').trim()).find(Boolean) ?? null;
  } else {
    const anyBox = await first<{ id: number; booking_tracking_script: string | null }>(
      env.DB,
      'SELECT id, booking_tracking_script FROM mailboxes WHERE domain_id = ? LIMIT 1',
      domainRow.id,
    );
    if (anyBox) {
      const brand = await resolveDomainBrandForMailbox(env.DB, anyBox.id, {
        appUrl: settings.appUrl,
        fallbackInstanceName: domainRow.name,
      });
      brandName = brand.companyName;
      brandLogoUrl = brand.logoPath;
      directoryTrackingScript = (anyBox.booking_tracking_script ?? '').trim() || null;
    }
  }

  return {
    domainName: domainRow.name,
    brandName,
    brandLogoUrl,
    instanceName: settings.instanceName,
    trackingScript: directoryTrackingScript,
    eventTypes: rows.map((r) => ({
      id: r.id,
      username: usernameFromEmail(r.user_email),
      slug: r.slug,
      title: r.title,
      description: r.description,
      durationMinutes: r.duration_minutes,
      locationType: r.location_type,
      locationValue: r.location_value,
      hostName: r.host_name,
      bookingPath: `/${encodeURIComponent(r.slug)}`,
    })),
  };
}

export async function resolvePublicEventByDomainSlug(
  db: D1Database,
  domainName: string,
  slug: string,
  username?: string,
): Promise<ResolvedPublicEvent> {
  const cleanDomain = domainName.trim().toLowerCase();
  const targetSlug = slug.trim().toLowerCase();
  const candidates = await all<ResolvedPublicEvent>(
    db,
    `SELECT et.*, m.address AS mailbox_address, m.display_name AS mailbox_display_name, m.brand_label AS mailbox_brand_label,
            m.booking_tracking_script AS mailbox_tracking_script,
            COALESCE(NULLIF(m.display_name, ''), NULLIF(u.name, ''), u.email) AS host_name,
            u.name AS user_name,
            u.email AS user_email
       FROM booking_event_types et
       JOIN mailboxes m ON m.id = et.mailbox_id
       JOIN domains d ON d.id = m.domain_id
       JOIN users u ON u.id = et.user_id
      WHERE LOWER(d.name) = LOWER(?) AND et.slug = ? AND et.is_active = 1 AND u.status = 'active'
      ORDER BY et.created_at ASC`,
    cleanDomain,
    targetSlug,
  );
  if (!candidates.length) throw notFound('Booking page not found.');
  if (username?.trim()) {
    const targetUser = username.trim().toLowerCase();
    const matched = candidates.find((c) => usernameFromEmail(c.user_email) === targetUser);
    if (!matched) throw notFound('Booking page not found.');
    return matched;
  }
  return candidates[0];
}

export async function getPublicEventTypeByDomainSlug(
  env: Env,
  domainName: string,
  slug: string,
  username?: string,
): Promise<PublicBookingEventInfo> {
  const settings = await loadSettings(env.DB);
  const ev = await resolvePublicEventByDomainSlug(env.DB, domainName, slug, username);
  const avail = await loadUserAvailabilityInternal(env.DB, ev.user_id);
  const brand = await resolveDomainBrandForMailbox(env.DB, ev.mailbox_id, {
    appUrl: settings.appUrl,
    fallbackInstanceName: settings.instanceName,
  });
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
    brandName: brand.companyName,
    brandLogoUrl: brand.logoPath,
    trackingScript: resolveEffectiveTrackingScript(ev.tracking_script, ev.mailbox_tracking_script),
  };
}

export async function getPublicSlotsByDomainSlug(
  env: Env,
  domainName: string,
  slug: string,
  fromDate: string,
  toDate: string,
  username?: string,
): Promise<AvailableSlot[]> {
  const ev = await resolvePublicEventByDomainSlug(env.DB, domainName, slug, username);
  const { slots } = await computeOpenSlotsForEvent(env.DB, ev, fromDate, toDate);
  return slots;
}

export async function createPublicBookingByDomainSlug(
  env: Env,
  domainName: string,
  slug: string,
  input: {
    startIso: string;
    guestName: string;
    guestEmail: string;
    guestTimezone?: string;
    guestNotes?: string;
    additionalGuests?: RecipientInput[];
    originUrl?: string;
  },
  username?: string,
): Promise<BookingConfirmation> {
  const ev = await resolvePublicEventByDomainSlug(env.DB, domainName, slug, username);
  return createPublicBookingForEvent(env, ev, input);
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
      additionalGuests: b.additionalGuests,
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
