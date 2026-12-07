-- Phase 2: E-Signatures & Cryptographic Audit Trail

CREATE TABLE signature_templates (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  template_kind TEXT NOT NULL DEFAULT 'uploaded' CHECK (template_kind IN ('builtin_nda', 'uploaded')),
  storage_backend TEXT NOT NULL DEFAULT 'r2_binding' CHECK (storage_backend IN ('r2_binding', 'r2_s3', 'd1')),
  pdf_key TEXT,
  pdf_sha256 TEXT,
  fields_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE TABLE signature_requests (
  id INTEGER PRIMARY KEY,
  envelope_id TEXT NOT NULL UNIQUE,
  token TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  thread_id INTEGER,
  title TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL,
  sender_email TEXT NOT NULL,
  signer_name TEXT NOT NULL,
  signer_email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'viewed', 'signed', 'voided', 'expired')),
  storage_backend TEXT NOT NULL CHECK (storage_backend IN ('r2_binding', 'r2_s3', 'd1')),
  original_pdf_key TEXT NOT NULL,
  original_sha256 TEXT NOT NULL,
  signed_pdf_key TEXT,
  signed_sha256 TEXT,
  certificate_sha256 TEXT,
  signature_type TEXT CHECK (signature_type IN ('drawn', 'typed')),
  signature_text TEXT,
  signer_ip TEXT,
  signer_user_agent TEXT,
  signed_at INTEGER,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE signature_audit_events (
  id INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES signature_requests(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('created', 'sent', 'viewed', 'signed', 'completed', 'voided')),
  actor_name TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  document_sha256 TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_sig_templates_user ON signature_templates(user_id, created_at DESC);
CREATE INDEX idx_sig_req_user ON signature_requests(user_id, created_at DESC);
CREATE INDEX idx_sig_req_token ON signature_requests(token);
CREATE INDEX idx_sig_audit_req ON signature_audit_events(request_id, created_at ASC);
