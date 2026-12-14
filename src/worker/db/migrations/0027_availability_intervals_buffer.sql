-- Support split-shift daily time intervals and per-user meeting buffer minutes in booking_availability.
-- Preserves existing start_time, end_time, and UNIQUE(user_id, day_of_week) for zero-downtime live upgrades.

ALTER TABLE booking_availability ADD COLUMN intervals_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE booking_availability ADD COLUMN buffer_minutes INTEGER NOT NULL DEFAULT 0;
