-- Upgrade Booking Event Types to support static confirmation email attachments (R2 + D1 fallback)
-- and optional linked E-Signature templates that auto-generate personalized signing links on booking.

ALTER TABLE booking_event_types ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE booking_event_types ADD COLUMN linked_signature_template_id TEXT;

CREATE TABLE IF NOT EXISTS booking_file_chunks (
  file_key TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data_b64 TEXT NOT NULL,
  PRIMARY KEY (file_key, chunk_index)
);
