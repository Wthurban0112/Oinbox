-- Per-event-type and per-booking sender identity mode ('user' vs 'company')
-- with customizable company sender local-part prefix (default: 'booking+invite').

ALTER TABLE booking_event_types ADD COLUMN sender_mode TEXT NOT NULL DEFAULT 'user';
ALTER TABLE booking_event_types ADD COLUMN company_sender_prefix TEXT NOT NULL DEFAULT 'booking+invite';

ALTER TABLE bookings ADD COLUMN sender_mode TEXT NOT NULL DEFAULT 'user';
ALTER TABLE bookings ADD COLUMN company_sender_prefix TEXT NOT NULL DEFAULT 'booking+invite';
