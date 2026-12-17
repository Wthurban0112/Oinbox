-- Outbound booking link & direct calendar invite log for 360° CRM contact history & one-click Resend.
CREATE TABLE IF NOT EXISTS booking_invite_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  mailbox_id TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  recipient_name TEXT,
  invite_type TEXT NOT NULL CHECK (invite_type IN ('booking_link', 'direct_invite')),
  event_title TEXT NOT NULL,
  event_type_id TEXT,
  booking_id TEXT,
  sender_mode TEXT NOT NULL DEFAULT 'user',
  company_sender_prefix TEXT,
  meeting_start_utc TEXT,
  meeting_end_utc TEXT,
  location_value TEXT,
  custom_subject TEXT,
  custom_message TEXT,
  sent_count INTEGER NOT NULL DEFAULT 1,
  last_sent_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_booking_invite_logs_user_recipient
  ON booking_invite_logs(user_id, recipient_email, last_sent_at DESC);
