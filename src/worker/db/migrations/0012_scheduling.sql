-- Phase 1: Scheduling & Booking (event types, weekly availability rules, date overrides, bookings)

CREATE TABLE booking_types (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  duration_min INTEGER NOT NULL DEFAULT 30 CHECK (duration_min BETWEEN 5 AND 480),
  buffer_before_min INTEGER NOT NULL DEFAULT 0 CHECK (buffer_before_min BETWEEN 0 AND 240),
  buffer_after_min INTEGER NOT NULL DEFAULT 0 CHECK (buffer_after_min BETWEEN 0 AND 240),
  min_notice_min INTEGER NOT NULL DEFAULT 60 CHECK (min_notice_min >= 0),
  max_days_ahead INTEGER NOT NULL DEFAULT 30 CHECK (max_days_ahead BETWEEN 1 AND 365),
  timezone TEXT NOT NULL DEFAULT 'UTC',
  location TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE availability_rules (
  id INTEGER PRIMARY KEY,
  booking_type_id INTEGER NOT NULL REFERENCES booking_types(id) ON DELETE CASCADE,
  day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  start_min INTEGER NOT NULL CHECK (start_min BETWEEN 0 AND 1439),
  end_min INTEGER NOT NULL CHECK (end_min BETWEEN 1 AND 1440 AND end_min > start_min)
);

CREATE TABLE availability_overrides (
  id INTEGER PRIMARY KEY,
  booking_type_id INTEGER NOT NULL REFERENCES booking_types(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  is_unavailable INTEGER NOT NULL DEFAULT 1,
  start_min INTEGER,
  end_min INTEGER,
  UNIQUE (booking_type_id, date)
);

CREATE TABLE bookings (
  id INTEGER PRIMARY KEY,
  booking_type_id INTEGER NOT NULL REFERENCES booking_types(id) ON DELETE CASCADE,
  mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  uid TEXT NOT NULL UNIQUE,
  cancel_token TEXT NOT NULL UNIQUE,
  guest_name TEXT NOT NULL,
  guest_email TEXT NOT NULL,
  guest_timezone TEXT NOT NULL DEFAULT 'UTC',
  notes TEXT NOT NULL DEFAULT '',
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'cancelled')),
  cancelled_at INTEGER,
  cancel_reason TEXT,
  ics_sent INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_booking_types_user ON booking_types(user_id);
CREATE INDEX idx_avail_rules_type ON availability_rules(booking_type_id, day_of_week);
CREATE INDEX idx_bookings_type_time ON bookings(booking_type_id, start_at, end_at, status);
CREATE INDEX idx_bookings_mailbox_time ON bookings(mailbox_id, start_at);
