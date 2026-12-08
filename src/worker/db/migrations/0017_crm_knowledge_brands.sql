-- Multi-Business Identity Badges, Auto-Enriched CRM Contacts, and Per-Business AI Knowledge Snippets

ALTER TABLE mailboxes ADD COLUMN brand_label TEXT;
ALTER TABLE mailboxes ADD COLUMN brand_color TEXT NOT NULL DEFAULT '#3b82f6';

CREATE TABLE IF NOT EXISTS crm_contacts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  full_name TEXT,
  company TEXT,
  phone TEXT,
  tags TEXT,
  private_notes TEXT,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_contacts_user_email
  ON crm_contacts(user_id, email);

CREATE INDEX IF NOT EXISTS idx_crm_contacts_user_updated
  ON crm_contacts(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS ai_knowledge_snippets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  mailbox_id TEXT NOT NULL,
  title TEXT NOT NULL,
  keywords TEXT,
  content TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_knowledge_mailbox_active
  ON ai_knowledge_snippets(mailbox_id, is_active, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_knowledge_user_mailbox
  ON ai_knowledge_snippets(user_id, mailbox_id, created_at DESC);
