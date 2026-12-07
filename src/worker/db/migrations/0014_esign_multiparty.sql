-- Phase 2 Enhancement: Multi-Party Signing & Post-Signing Custom Packet Delivery

ALTER TABLE signature_templates ADD COLUMN post_sign_attachment_key TEXT;
ALTER TABLE signature_templates ADD COLUMN post_sign_attachment_name TEXT;
ALTER TABLE signature_templates ADD COLUMN post_sign_attachment_content_type TEXT;
ALTER TABLE signature_templates ADD COLUMN post_sign_delivery_mode TEXT NOT NULL DEFAULT 'separate_attachment' CHECK (post_sign_delivery_mode IN ('separate_attachment', 'merge_into_pdf'));
ALTER TABLE signature_templates ADD COLUMN post_sign_booking_url TEXT;
ALTER TABLE signature_templates ADD COLUMN post_sign_message TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS signature_request_signers (
  id INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES signature_requests(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('recipient', 'sender')),
  signing_order INTEGER NOT NULL DEFAULT 1,
  signer_name TEXT NOT NULL,
  signer_email TEXT NOT NULL,
  signing_token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('waiting', 'pending', 'viewed', 'signed', 'declined')),
  submissions_json TEXT NOT NULL DEFAULT '[]',
  signer_ip TEXT,
  signer_user_agent TEXT,
  viewed_at INTEGER,
  signed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sig_req_signers_req ON signature_request_signers(request_id, signing_order ASC);
CREATE INDEX IF NOT EXISTS idx_sig_req_signers_token ON signature_request_signers(signing_token);
