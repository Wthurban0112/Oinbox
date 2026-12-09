-- Deterministic Auto-Routing Folder Rules (zero Workers AI neurons).
-- Incoming emails matching active rules automatically file into custom_folders.

CREATE TABLE IF NOT EXISTS folder_routing_rules (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  mailbox_id TEXT,
  folder_id TEXT NOT NULL,
  name TEXT NOT NULL,
  match_field TEXT NOT NULL CHECK (match_field IN ('sender_email', 'sender_domain', 'subject', 'body_or_subject')),
  match_operator TEXT NOT NULL CHECK (match_operator IN ('contains', 'equals', 'ends_with')),
  match_value TEXT NOT NULL,
  mark_as_read INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_folder_rules_user_priority
  ON folder_routing_rules(user_id, is_active, priority ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_folder_rules_folder
  ON folder_routing_rules(folder_id);
