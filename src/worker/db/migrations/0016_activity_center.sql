-- Unified In-App Activity Center and per-mailbox Proactive Follow-Up Reminders toggle.

CREATE TABLE IF NOT EXISTS activity_logs (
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
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activity_user_created ON activity_logs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_user_unread ON activity_logs(user_id, is_read, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_dedupe ON activity_logs(user_id, dedupe_key);

ALTER TABLE mailboxes ADD COLUMN proactive_followup_enabled INTEGER NOT NULL DEFAULT 0;
