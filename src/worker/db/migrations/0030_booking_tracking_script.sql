-- Custom tracking script support for public booking pages (per-event-type override and per-mailbox default).
ALTER TABLE booking_event_types ADD COLUMN tracking_script TEXT;
ALTER TABLE mailboxes ADD COLUMN booking_tracking_script TEXT;
