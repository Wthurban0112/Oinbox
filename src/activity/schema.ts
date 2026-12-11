// Self-initializing D1 schema for the Activity Center & Proactive Follow-Up engine.
// Mirrors src/worker/db/migrations/0016_activity_center.sql using CREATE TABLE IF NOT EXISTS
// and PRAGMA table_info column checks so live Cloudflare deployments work immediately on merge.

export async function ensureActivityTables(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS activity_logs (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        mailbox_id TEXT,
        event_type TEXT NOT NULL CHECK (event_type IN (
          'ai.draft_created',
          'booking.created',
          'booking.cancelled',
          'document.viewed',
          'document.signed',
          'followup.nudged',
          'email.received'
        )),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        action_url TEXT,
        dedupe_key TEXT,
        is_read INTEGER NOT NULL DEFAULT 0,
        is_dismissed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`,
    ),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_activity_user_created ON activity_logs(user_id, created_at DESC)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_activity_user_unread ON activity_logs(user_id, is_read, created_at DESC)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_activity_dedupe ON activity_logs(user_id, dedupe_key)'),
  ]);

  // Backwards-compatible safeguard for existing live D1 databases.
  const [{ results: mailboxCols }, { results: activityCols }] = await Promise.all([
    db.prepare('PRAGMA table_info(mailboxes)').all<{ name: string }>(),
    db.prepare('PRAGMA table_info(activity_logs)').all<{ name: string }>(),
  ]);

  if (mailboxCols?.length && !mailboxCols.some((c) => c.name === 'proactive_followup_enabled')) {
    await db
      .prepare('ALTER TABLE mailboxes ADD COLUMN proactive_followup_enabled INTEGER NOT NULL DEFAULT 0')
      .run()
      .catch(() => undefined);
  }
  if (activityCols?.length && !activityCols.some((c) => c.name === 'dedupe_key')) {
    await db
      .prepare('ALTER TABLE activity_logs ADD COLUMN dedupe_key TEXT')
      .run()
      .catch(() => undefined);
  }
  if (activityCols?.length && !activityCols.some((c) => c.name === 'is_dismissed')) {
    await db
      .prepare('ALTER TABLE activity_logs ADD COLUMN is_dismissed INTEGER NOT NULL DEFAULT 0')
      .run()
      .catch(() => undefined);
  }
}
