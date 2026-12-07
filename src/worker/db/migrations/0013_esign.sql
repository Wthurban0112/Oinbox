-- Native DocuSeal-style PDF E-Signatures & Audit Trail tables

CREATE TABLE IF NOT EXISTS signature_templates (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  file_key TEXT NOT NULL,
  fields_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS signature_requests (
  id INTEGER PRIMARY KEY,
  template_id INTEGER NOT NULL REFERENCES signature_templates(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  signer_name TEXT NOT NULL,
  signer_email TEXT NOT NULL,
  signing_token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'viewed', 'completed', 'declined')),
  signed_file_key TEXT,
  document_hash_sha256 TEXT,
  audit_log_json TEXT NOT NULL DEFAULT '[]',
  viewed_at INTEGER,
  completed_at INTEGER,
  created_at INTEGER NOT NULL
);

-- Safe D1 fallback blob chunks (up to 1.5 MB PDFs) when env.DOCS_BUCKET is not bound.
CREATE TABLE IF NOT EXISTS signature_file_chunks (
  file_key TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data_b64 TEXT NOT NULL,
  PRIMARY KEY (file_key, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_signature_templates_user ON signature_templates(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_signature_requests_user ON signature_requests(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_signature_requests_token ON signature_requests(signing_token);
