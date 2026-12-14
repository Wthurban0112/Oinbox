-- Support ad-hoc Direct Calendar Invites in bookings without requiring a pre-made Event Type.
-- Adds nullable mailbox_id, custom_title, custom_location, and custom_duration_minutes columns.

ALTER TABLE bookings ADD COLUMN mailbox_id INTEGER;
ALTER TABLE bookings ADD COLUMN custom_title TEXT;
ALTER TABLE bookings ADD COLUMN custom_location TEXT;
ALTER TABLE bookings ADD COLUMN custom_duration_minutes INTEGER;
