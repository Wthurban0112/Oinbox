// Centralized, fail-safe Activity Logger for OpenInbox asynchronous workflows
// (AI auto-drafts, bookings, e-signatures, and proactive follow-ups).
// Every call is wrapped in try/catch so activity logging NEVER disrupts primary user flows.
import { all, first, run } from '../worker/db/db';
import type { ActivityEventType } from './types';

export interface LogActivityPayload {
  userId: string | number;
  mailboxId?: string | number | null;
  eventType: ActivityEventType;
  title: string;
  description?: string;
  actionUrl?: string | null;
  dedupeKey?: string | null;
}

export async function logActivity(db: D1Database, payload: LogActivityPayload): Promise<string | null> {
  try {
    const userId = String(payload.userId).trim();
    if (!userId) return null;
    const mailboxId = payload.mailboxId !== undefined && payload.mailboxId !== null ? String(payload.mailboxId) : null;
    const dedupeKey = payload.dedupeKey?.trim() || null;

    if (dedupeKey) {
      const existing = await first<{ id: string }>(
        db,
        'SELECT id FROM activity_logs WHERE user_id = ? AND dedupe_key = ? LIMIT 1',
        userId,
        dedupeKey,
      );
      if (existing) return null;
    }

    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    await run(
      db,
      `INSERT INTO activity_logs (id, user_id, mailbox_id, event_type, title, description, action_url, dedupe_key, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      id,
      userId,
      mailboxId,
      payload.eventType,
      payload.title.trim().slice(0, 180),
      (payload.description ?? '').trim().slice(0, 400),
      payload.actionUrl?.trim().slice(0, 500) || null,
      dedupeKey,
      createdAt,
    );
    return id;
  } catch {
    // Activity logging is strictly best-effort and must never fail primary email/booking/signing flows.
    return null;
  }
}

// Logs an activity item for every active user who has access to a mailbox (multi-tenant safe).
export async function logMailboxActivity(
  db: D1Database,
  mailboxId: number,
  payload: Omit<LogActivityPayload, 'userId' | 'mailboxId'>,
): Promise<void> {
  try {
    const members = await all<{ user_id: number }>(
      db,
      `SELECT mm.user_id
         FROM mailbox_members mm
         JOIN users u ON u.id = mm.user_id
        WHERE mm.mailbox_id = ? AND u.status = 'active'`,
      mailboxId,
    );
    for (const m of members) {
      await logActivity(db, {
        ...payload,
        userId: m.user_id,
        mailboxId,
      });
    }
  } catch {
    // Never fail caller.
  }
}
