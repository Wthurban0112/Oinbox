// Auto-Enriched CRM Contact service & 360-degree cross-module interaction aggregator.
// Strictly enforces multi-tenant isolation by signed-in user_id and accessible mailbox_ids.
import type { SessionUser } from '../worker/types';
import { all, first, placeholders, run } from '../worker/db/db';
import { accessibleMailboxes } from '../worker/auth/access';
import { badRequest } from '../worker/lib/errors';
import { isValidAddress, normalizeAddress } from '../worker/mail/address';
import type {
  CrmBookingItem,
  CrmContact,
  CrmContactProfile,
  CrmContactSummary,
  CrmDocumentItem,
  CrmSentInviteItem,
  CrmThreadItem,
} from './types';

interface CrmContactRow {
  id: string;
  user_id: string;
  email: string;
  full_name: string | null;
  company: string | null;
  phone: string | null;
  tags: string | null;
  private_notes: string | null;
  updated_at: string;
}

export function normalizeCrmEmail(raw: string): string {
  const email = normalizeAddress(raw.trim());
  if (!email || !isValidAddress(email)) {
    throw badRequest('Enter a valid email address.');
  }
  return email;
}

export function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return [...new Set(parsed.map((v) => String(v ?? '').trim()).filter(Boolean))].slice(0, 20);
      }
    } catch {
      // fall through to comma-separated parsing
    }
  }
  return [...new Set(trimmed.split(',').map((s) => s.trim()).filter(Boolean))].slice(0, 20);
}

export function serializeTags(tags: string[] | string | null | undefined): string | null {
  const list = Array.isArray(tags)
    ? [...new Set(tags.map((s) => s.trim()).filter(Boolean))].slice(0, 20)
    : parseTags(tags);
  return list.length ? JSON.stringify(list) : null;
}

function rowToContact(row: CrmContactRow): CrmContact {
  return {
    id: row.id,
    userId: row.user_id,
    email: row.email,
    fullName: row.full_name ?? '',
    company: row.company ?? '',
    phone: row.phone ?? '',
    tags: parseTags(row.tags),
    privateNotes: row.private_notes ?? '',
    updatedAt: row.updated_at,
  };
}

export interface UpsertCrmContactInput {
  email: string;
  fullName?: string | null;
  company?: string | null;
  phone?: string | null;
  tags?: string[] | string | null;
  privateNotes?: string | null;
}

export async function upsertCrmContact(
  db: D1Database,
  user: SessionUser,
  input: UpsertCrmContactInput,
): Promise<CrmContact> {
  const uid = String(user.id);
  const email = normalizeCrmEmail(input.email);
  const existing = await first<CrmContactRow>(
    db,
    'SELECT * FROM crm_contacts WHERE user_id = ? AND email = ?',
    uid,
    email,
  );

  const now = new Date().toISOString();
  const id = existing?.id ?? crypto.randomUUID();
  const fullName =
    input.fullName === undefined ? (existing?.full_name ?? null) : (input.fullName?.trim().slice(0, 120) || null);
  const company =
    input.company === undefined ? (existing?.company ?? null) : (input.company?.trim().slice(0, 120) || null);
  const phone =
    input.phone === undefined ? (existing?.phone ?? null) : (input.phone?.trim().slice(0, 60) || null);
  const tags = input.tags === undefined ? (existing?.tags ?? null) : serializeTags(input.tags);
  const privateNotes =
    input.privateNotes === undefined
      ? (existing?.private_notes ?? null)
      : (input.privateNotes?.slice(0, 8000) || null);

  if (existing) {
    await run(
      db,
      `UPDATE crm_contacts
          SET full_name = ?, company = ?, phone = ?, tags = ?, private_notes = ?, updated_at = ?
        WHERE id = ? AND user_id = ?`,
      fullName,
      company,
      phone,
      tags,
      privateNotes,
      now,
      id,
      uid,
    );
  } else {
    await run(
      db,
      `INSERT INTO crm_contacts (id, user_id, email, full_name, company, phone, tags, private_notes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, email) DO UPDATE SET
         full_name = excluded.full_name,
         company = excluded.company,
         phone = excluded.phone,
         tags = excluded.tags,
         private_notes = excluded.private_notes,
         updated_at = excluded.updated_at`,
      id,
      uid,
      email,
      fullName,
      company,
      phone,
      tags,
      privateNotes,
      now,
    );
  }

  return {
    id,
    userId: uid,
    email,
    fullName: fullName ?? '',
    company: company ?? '',
    phone: phone ?? '',
    tags: parseTags(tags),
    privateNotes: privateNotes ?? '',
    updatedAt: now,
  };
}

export async function listCrmContacts(
  db: D1Database,
  user: SessionUser,
  opts: { query?: string; limit?: number } = {},
): Promise<CrmContactSummary[]> {
  const uid = String(user.id);
  const q = (opts.query ?? '').trim().toLowerCase();
  const limit = Math.min(Math.max(Math.round(opts.limit ?? 25), 1), 100);

  let rows: CrmContactRow[];
  if (q) {
    const like = `%${q.replace(/[%_]/g, '')}%`;
    rows = await all<CrmContactRow>(
      db,
      `SELECT id, user_id, email, full_name, company, phone, tags, private_notes, updated_at
         FROM crm_contacts
        WHERE user_id = ?
          AND (
            LOWER(email) LIKE ?
            OR LOWER(COALESCE(full_name, '')) LIKE ?
            OR LOWER(COALESCE(company, '')) LIKE ?
            OR LOWER(COALESCE(tags, '')) LIKE ?
          )
        ORDER BY updated_at DESC, LOWER(COALESCE(NULLIF(full_name, ''), email)) ASC
        LIMIT ?`,
      uid,
      like,
      like,
      like,
      like,
      limit,
    );
  } else {
    rows = await all<CrmContactRow>(
      db,
      `SELECT id, user_id, email, full_name, company, phone, tags, private_notes, updated_at
         FROM crm_contacts
        WHERE user_id = ?
        ORDER BY updated_at DESC, LOWER(COALESCE(NULLIF(full_name, ''), email)) ASC
        LIMIT ?`,
      uid,
      limit,
    );
  }

  return rows.map((row) => ({
    id: row.id,
    email: row.email,
    fullName: row.full_name ?? '',
    full_name: row.full_name ?? '',
    company: row.company ?? '',
    phone: row.phone ?? '',
    tags: parseTags(row.tags),
    updatedAt: row.updated_at,
  }));
}

// Saves brand-new recipients into crm_contacts for the authenticated user without overwriting
// existing contact metadata (fills full_name only if an existing record had none).
export async function saveNewRecipientsToCrm(
  db: D1Database,
  userId: number,
  recipients: Array<{ email: string; name?: string }>,
): Promise<number> {
  if (!recipients.length) return 0;
  const uid = String(userId);
  const now = new Date().toISOString();
  let savedCount = 0;

  for (const r of recipients) {
    const email = normalizeAddress(r.email.trim());
    if (!email || !isValidAddress(email)) continue;
    const cleanName = (r.name ?? '').trim().slice(0, 120) || null;
    try {
      const existing = await first<{ id: string; full_name: string | null }>(
        db,
        'SELECT id, full_name FROM crm_contacts WHERE user_id = ? AND email = ?',
        uid,
        email,
      );
      if (!existing) {
        await run(
          db,
          `INSERT INTO crm_contacts (id, user_id, email, full_name, company, phone, tags, private_notes, updated_at)
           VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, ?)
           ON CONFLICT (user_id, email) DO NOTHING`,
          crypto.randomUUID(),
          uid,
          email,
          cleanName,
          now,
        );
        savedCount++;
      } else if (!existing.full_name && cleanName) {
        await run(
          db,
          'UPDATE crm_contacts SET full_name = ?, updated_at = ? WHERE id = ? AND user_id = ?',
          cleanName,
          now,
          existing.id,
          uid,
        );
      }
    } catch {
      // Never break primary booking/invite delivery if CRM save fails.
    }
  }
  return savedCount;
}

export async function getCrmContactProfile(
  db: D1Database,
  user: SessionUser,
  rawEmail: string,
  fallbackName?: string,
): Promise<CrmContactProfile> {
  const uid = String(user.id);
  const email = normalizeCrmEmail(rawEmail);
  const access = await accessibleMailboxes(db, user);
  const mailboxIds = access.map((a) => a.mailboxId);

  const existing = await first<CrmContactRow>(
    db,
    'SELECT * FROM crm_contacts WHERE user_id = ? AND email = ?',
    uid,
    email,
  );

  // Best-effort name auto-enrichment from contacts table if user hasn't saved a CRM name yet.
  let inferredName = existing?.full_name ?? '';
  if (!inferredName && fallbackName?.trim()) {
    inferredName = fallbackName.trim();
  }
  if (!inferredName && mailboxIds.length) {
    try {
      const cRow = await first<{ name: string }>(
        db,
        `SELECT MAX(name) AS name FROM contacts WHERE mailbox_id IN (${placeholders(mailboxIds.length)}) AND LOWER(address) = ?`,
        ...mailboxIds,
        email,
      );
      if (cRow?.name?.trim()) inferredName = cRow.name.trim();
    } catch {
      // Optional enrichment
    }
  }

  // 1. Past email threads strictly within the signed-in user's accessible mailboxes.
  let threadCount = 0;
  let threads: CrmThreadItem[] = [];
  if (mailboxIds.length) {
    try {
      // Escape LIKE wildcards while matching the normalized email inside participants JSON.
      const escaped = email.replace(/[%_\\]/g, '\\$&');
      const likePattern = `%"${escaped}"%`;
      const [countRow, threadRows] = await Promise.all([
        first<{ cnt: number }>(
          db,
          `SELECT COUNT(*) AS cnt
             FROM threads
            WHERE mailbox_id IN (${placeholders(mailboxIds.length)})
              AND folder != 'trash'
              AND LOWER(participants) LIKE ? ESCAPE '\\'`,
          ...mailboxIds,
          likePattern,
        ),
        all<{
          id: number;
          mailbox_id: number;
          subject: string;
          snippet: string;
          folder: string;
          unread_count: number;
          last_message_at: number;
        }>(
          db,
          `SELECT id, mailbox_id, subject, snippet, folder, unread_count, last_message_at
             FROM threads
            WHERE mailbox_id IN (${placeholders(mailboxIds.length)})
              AND folder != 'trash'
              AND LOWER(participants) LIKE ? ESCAPE '\\'
            ORDER BY last_message_at DESC
            LIMIT 8`,
          ...mailboxIds,
          likePattern,
        ),
      ]);
      threadCount = countRow?.cnt ?? 0;
      threads = threadRows.map((r) => ({
        id: r.id,
        mailboxId: r.mailbox_id,
        subject: r.subject,
        snippet: r.snippet,
        folder: r.folder,
        unreadCount: r.unread_count,
        lastMessageAt: r.last_message_at,
      }));
    } catch {
      threadCount = 0;
      threads = [];
    }
  }

  // 2. Upcoming & past bookings (strictly scoped to user_id).
  let bookings: CrmBookingItem[] = [];
  try {
    const rows = await all<{
      id: number;
      event_title: string;
      start_time_utc: number;
      end_time_utc: number;
      status: 'confirmed' | 'cancelled';
      guest_timezone: string;
    }>(
      db,
      `SELECT b.id, COALESCE(NULLIF(b.custom_title, ''), et.title, 'Meeting') AS event_title, b.start_time_utc, b.end_time_utc, b.status, b.guest_timezone
         FROM bookings b
         LEFT JOIN booking_event_types et ON et.id = b.event_type_id
        WHERE b.user_id = ? AND LOWER(b.guest_email) = ?
        ORDER BY b.start_time_utc DESC
        LIMIT 10`,
      user.id,
      email,
    );
    bookings = rows.map((r) => ({
      id: r.id,
      eventTitle: r.event_title,
      startTimeUtc: r.start_time_utc,
      endTimeUtc: r.end_time_utc,
      status: r.status,
      guestTimezone: r.guest_timezone,
    }));
  } catch {
    // Optional table or query unavailable; keep empty bookings array.
  }

  // 3. Sent / signed e-signature documents & NDAs (strictly scoped to user_id, safe if tables absent).
  let documents: CrmDocumentItem[] = [];
  try {
    const rows = await all<{
      id: number;
      template_title: string;
      status: string;
      created_at: number;
      completed_at: number | null;
    }>(
      db,
      `SELECT r.id, t.title AS template_title, r.status, r.created_at, r.completed_at
         FROM signature_requests r
         JOIN signature_templates t ON t.id = r.template_id
        WHERE r.user_id = ?
          AND (
            LOWER(r.signer_email) = ?
            OR EXISTS (
              SELECT 1 FROM signature_request_signers s
               WHERE s.request_id = r.id AND LOWER(s.signer_email) = ?
            )
          )
        ORDER BY r.created_at DESC
        LIMIT 10`,
      user.id,
      email,
      email,
    );
    documents = rows.map((r) => ({
      id: r.id,
      templateTitle: r.template_title,
      status: r.status,
      createdAt: r.created_at,
      completedAt: r.completed_at,
    }));
  } catch {
    // Fallback query if signature_request_signers doesn't exist yet, or silently keep empty if e-sign isn't present.
    try {
      const rows = await all<{
        id: number;
        template_title: string;
        status: string;
        created_at: number;
        completed_at: number | null;
      }>(
        db,
        `SELECT r.id, t.title AS template_title, r.status, r.created_at, r.completed_at
           FROM signature_requests r
           JOIN signature_templates t ON t.id = r.template_id
          WHERE r.user_id = ? AND LOWER(r.signer_email) = ?
          ORDER BY r.created_at DESC
          LIMIT 10`,
        user.id,
        email,
      );
      documents = rows.map((r) => ({
        id: r.id,
        templateTitle: r.template_title,
        status: r.status,
        createdAt: r.created_at,
        completedAt: r.completed_at,
      }));
    } catch {
      // E-signature tables absent; keep empty documents array.
    }
  }

  // 4. Sent booking links & direct calendar invites (strictly scoped to user_id & normalized recipient_email).
  let sentInvites: CrmSentInviteItem[] = [];
  try {
    const inviteRows = await all<{
      id: string;
      mailbox_id: string;
      recipient_email: string;
      recipient_name: string | null;
      invite_type: 'booking_link' | 'direct_invite';
      event_title: string;
      event_type_id: string | null;
      booking_id: string | null;
      sender_mode: string | null;
      meeting_start_utc: string | null;
      meeting_end_utc: string | null;
      location_value: string | null;
      sent_count: number;
      last_sent_at: string;
    }>(
      db,
      `SELECT id, mailbox_id, recipient_email, recipient_name, invite_type, event_title,
              event_type_id, booking_id, sender_mode, meeting_start_utc, meeting_end_utc,
              location_value, sent_count, last_sent_at
         FROM booking_invite_logs
        WHERE user_id = ? AND recipient_email = ?
        ORDER BY last_sent_at DESC
        LIMIT 15`,
      uid,
      email,
    );
    sentInvites = inviteRows.map((r) => ({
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
    }));
  } catch {
    // Table absent on uninitialized DB; keep empty sentInvites array.
  }

  const contact: CrmContact = existing
    ? {
        ...rowToContact(existing),
        fullName: existing.full_name || inferredName,
      }
    : {
        id: null,
        userId: uid,
        email,
        fullName: inferredName,
        company: '',
        phone: '',
        tags: [],
        privateNotes: '',
        updatedAt: null,
      };

  return {
    contact,
    history: {
      threadCount,
      threads,
      bookings,
      documents,
      sentInvites,
    },
  };
}

// Fetches saved CRM notes/tags for AI context injection.
// Interactive callers pass a single userId; inbound auto-draft passes the mailbox's member userIds.
export async function getCrmContactForAi(
  db: D1Database,
  opts: { userId?: number | string | null; mailboxId?: number | null; email: string },
): Promise<CrmContact | null> {
  const normalized = normalizeAddress(opts.email.trim());
  if (!normalized || !isValidAddress(normalized)) return null;

  try {
    if (opts.userId !== undefined && opts.userId !== null) {
      const row = await first<CrmContactRow>(
        db,
        'SELECT * FROM crm_contacts WHERE user_id = ? AND email = ?',
        String(opts.userId),
        normalized,
      );
      return row ? rowToContact(row) : null;
    }

    if (opts.mailboxId) {
      const members = await all<{ user_id: number }>(
        db,
        'SELECT user_id FROM mailbox_members WHERE mailbox_id = ?',
        opts.mailboxId,
      );
      if (!members.length) return null;
      const uids = members.map((m) => String(m.user_id));
      const row = await first<CrmContactRow>(
        db,
        `SELECT * FROM crm_contacts
          WHERE user_id IN (${placeholders(uids.length)}) AND email = ?
          ORDER BY updated_at DESC
          LIMIT 1`,
        ...uids,
        normalized,
      );
      return row ? rowToContact(row) : null;
    }
  } catch {
    return null;
  }
  return null;
}
