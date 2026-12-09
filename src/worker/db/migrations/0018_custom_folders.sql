-- Custom Email Folders (separate from Labels) and optional folder assignment on threads.
-- Existing threads default to folder_id = NULL so all existing Inbox messages remain visible.

CREATE TABLE IF NOT EXISTS custom_folders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  mailbox_id TEXT,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#64748b',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_custom_folders_user_mailbox
  ON custom_folders(user_id, mailbox_id, created_at ASC);

ALTER TABLE threads ADD COLUMN folder_id TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_threads_folder_id
  ON threads(mailbox_id, folder_id, last_message_at DESC);
