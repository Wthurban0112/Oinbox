// Authenticated Hono router for OpenInbox's unified In-App Activity Center.
// Every endpoint enforces OpenInbox user session auth (mounted behind requireUser in app.ts)
// and strictly filters every SQL query by the signed-in user's `user_id`.
import { Hono } from 'hono';
import type { AppBindings } from '../worker/types';
import { currentUser } from '../worker/auth/middleware';
import { all, first, placeholders, run } from '../worker/db/db';
import { notFound } from '../worker/lib/errors';
import { runProactiveFollowups } from './followups';
import {
  ACTIVITY_FILTER_EVENT_TYPES,
  type ActivityEventType,
  type ActivityFeedResponse,
  type ActivityFilter,
  type ActivityLogItem,
  type ActivityUnreadResponse,
} from './types';

interface ActivityRow {
  id: string;
  user_id: string;
  mailbox_id: string | null;
  mailbox_address: string | null;
  brand_label: string | null;
  brand_color: string | null;
  event_type: ActivityEventType;
  title: string;
  description: string;
  action_url: string | null;
  is_read: number;
  created_at: string;
}

function toActivityItem(r: ActivityRow): ActivityLogItem {
  return {
    id: r.id,
    userId: r.user_id,
    mailboxId: r.mailbox_id,
    mailboxAddress: r.mailbox_address,
    brandLabel: r.brand_label,
    brandColor: r.brand_color,
    eventType: r.event_type,
    title: r.title,
    description: r.description,
    actionUrl: r.action_url,
    isRead: Boolean(r.is_read),
    createdAt: r.created_at,
  };
}

const SELECT_ACTIVITY = `
  SELECT a.id, a.user_id, a.mailbox_id, m.address AS mailbox_address, m.brand_label, m.brand_color,
         a.event_type, a.title, a.description, a.action_url, a.is_read, a.created_at
    FROM activity_logs a
    LEFT JOIN mailboxes m ON CAST(m.id AS TEXT) = a.mailbox_id
`;

export const activityRoutes = new Hono<AppBindings>();

// Chronological activity feed across all of the signed-in user's mailboxes & workflows.
activityRoutes.get('/activity', async (c) => {
  const user = currentUser(c);
  const uid = String(user.id);
  const rawFilter = (c.req.query('filter') ?? 'all') as ActivityFilter;
  const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 100);

  const filterTypes = rawFilter !== 'all' && rawFilter in ACTIVITY_FILTER_EVENT_TYPES
    ? ACTIVITY_FILTER_EVENT_TYPES[rawFilter]
    : null;

  const [rows, unreadRow] = await Promise.all([
    filterTypes
      ? all<ActivityRow>(
          c.env.DB,
          `${SELECT_ACTIVITY}
            WHERE a.user_id = ? AND a.is_dismissed = 0 AND a.event_type IN (${placeholders(filterTypes.length)})
            ORDER BY a.created_at DESC
            LIMIT ?`,
          uid,
          ...filterTypes,
          limit,
        )
      : all<ActivityRow>(
          c.env.DB,
          `${SELECT_ACTIVITY}
            WHERE a.user_id = ? AND a.is_dismissed = 0
            ORDER BY a.created_at DESC
            LIMIT ?`,
          uid,
          limit,
        ),
    first<{ cnt: number }>(
      c.env.DB,
      'SELECT COUNT(*) AS cnt FROM activity_logs WHERE user_id = ? AND is_dismissed = 0 AND is_read = 0',
      uid,
    ),
  ]);

  const payload: ActivityFeedResponse = {
    items: rows.map(toActivityItem),
    unreadCount: unreadRow?.cnt ?? 0,
  };
  return c.json(payload);
});

// Lightweight polling endpoint for top-bar badge & live pop-up toast banners.
activityRoutes.get('/activity/unread', async (c) => {
  const user = currentUser(c);
  const uid = String(user.id);
  const since = c.req.query('since')?.trim() || '';
  const limit = Math.min(Math.max(Number(c.req.query('limit')) || 5, 1), 20);

  const [unreadRow, latestRows] = await Promise.all([
    first<{ cnt: number }>(
      c.env.DB,
      'SELECT COUNT(*) AS cnt FROM activity_logs WHERE user_id = ? AND is_dismissed = 0 AND is_read = 0',
      uid,
    ),
    since
      ? all<ActivityRow>(
          c.env.DB,
          `${SELECT_ACTIVITY}
            WHERE a.user_id = ? AND a.is_dismissed = 0 AND a.is_read = 0 AND a.created_at > ?
            ORDER BY a.created_at DESC
            LIMIT ?`,
          uid,
          since,
          limit,
        )
      : all<ActivityRow>(
          c.env.DB,
          `${SELECT_ACTIVITY}
            WHERE a.user_id = ? AND a.is_dismissed = 0 AND a.is_read = 0
            ORDER BY a.created_at DESC
            LIMIT ?`,
          uid,
          limit,
        ),
  ]);

  const payload: ActivityUnreadResponse = {
    unreadCount: unreadRow?.cnt ?? 0,
    latest: latestRows.map(toActivityItem),
  };
  return c.json(payload);
});

activityRoutes.post('/activity/read-all', async (c) => {
  const uid = String(currentUser(c).id);
  await run(c.env.DB, 'UPDATE activity_logs SET is_read = 1 WHERE user_id = ? AND is_dismissed = 0 AND is_read = 0', uid);
  return c.json({ ok: true });
});

async function clearActivityForUser(db: D1Database, uid: string, scope: 'all' | 'read'): Promise<number> {
  const readClause = scope === 'read' ? 'AND is_read = 1' : '';
  // Archive deduplicated follow-up records so daily cron won't re-nudge dismissed items; delete regular rows.
  const [archived, deleted] = await Promise.all([
    run(
      db,
      `UPDATE activity_logs
          SET is_dismissed = 1, is_read = 1
        WHERE user_id = ? AND is_dismissed = 0 AND dedupe_key IS NOT NULL ${readClause}`,
      uid,
    ),
    run(
      db,
      `DELETE FROM activity_logs
        WHERE user_id = ? AND is_dismissed = 0 AND dedupe_key IS NULL ${readClause}`,
      uid,
    ),
  ]);
  return (archived.meta.changes ?? 0) + (deleted.meta.changes ?? 0);
}

// Clear all (or read-only via ?scope=read) activity items strictly for the authenticated user.
// Registered before /activity/:id so DELETE /activity/clear is matched cleanly.
activityRoutes.delete('/activity/clear', async (c) => {
  const uid = String(currentUser(c).id);
  const scope = c.req.query('scope') === 'read' ? 'read' : 'all';
  const cleared = await clearActivityForUser(c.env.DB, uid, scope);
  return c.json({ ok: true, cleared });
});

activityRoutes.post('/activity/clear', async (c) => {
  const uid = String(currentUser(c).id);
  const body = (await c.req.json().catch(() => ({}))) as { scope?: string };
  const scope = (c.req.query('scope') ?? body?.scope) === 'read' ? 'read' : 'all';
  const cleared = await clearActivityForUser(c.env.DB, uid, scope);
  return c.json({ ok: true, cleared });
});

activityRoutes.post('/activity/:id/read', async (c) => {
  const uid = String(currentUser(c).id);
  const id = c.req.param('id');
  const res = await run(c.env.DB, 'UPDATE activity_logs SET is_read = 1 WHERE id = ? AND user_id = ? AND is_dismissed = 0', id, uid);
  if (!res.meta.changes) throw notFound('Activity item not found.');
  return c.json({ ok: true });
});

// Dismiss/delete a single activity item strictly belonging to the authenticated user.
activityRoutes.delete('/activity/:id', async (c) => {
  const uid = String(currentUser(c).id);
  const id = c.req.param('id');
  const existing = await first<{ id: string; dedupe_key: string | null }>(
    c.env.DB,
    'SELECT id, dedupe_key FROM activity_logs WHERE id = ? AND user_id = ? AND is_dismissed = 0',
    id,
    uid,
  );
  if (!existing) throw notFound('Activity item not found.');

  if (existing.dedupe_key) {
    await run(c.env.DB, 'UPDATE activity_logs SET is_dismissed = 1, is_read = 1 WHERE id = ? AND user_id = ?', id, uid);
  } else {
    await run(c.env.DB, 'DELETE FROM activity_logs WHERE id = ? AND user_id = ?', id, uid);
  }
  return c.json({ ok: true });
});

// Manually trigger proactive follow-ups strictly scoped to the signed-in user.
activityRoutes.post('/activity/run-followups', async (c) => {
  const result = await runProactiveFollowups(c.env, { userId: currentUser(c).id });
  return c.json(result);
});
