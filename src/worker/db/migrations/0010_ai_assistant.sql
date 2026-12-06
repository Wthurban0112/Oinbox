-- Per-mailbox AI assistant controls (cost & prompt customization).
ALTER TABLE mailboxes ADD COLUMN ai_auto_draft_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mailboxes ADD COLUMN custom_ai_prompt TEXT NOT NULL DEFAULT '';
