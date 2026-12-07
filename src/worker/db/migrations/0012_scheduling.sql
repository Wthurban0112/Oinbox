-- Native Cal.com-style Scheduling & Booking tables (booking_event_types, booking_availability, bookings)

CREATE TABLE IF NOT EXISTS booking_event_types (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  duration_minutes INTEGER NOT NULL DEFAULT 30 CHECK (duration_minutes BETWEEN 5 AND 480),
  location_type TEXT NOT NULL DEFAULT 'custom_link' CHECK (location_type IN ('custom_link', 'phone', 'in_person')),
  location_value TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, slug)
);

CREATE TABLE IF NOT EXISTS booking_availability (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  start_time TEXT NOT NULL DEFAULT '09:00',
  end_time TEXT NOT NULL DEFAULT '17:00',
  is_enabled INTEGER NOT NULL DEFAULT 1,
  UNIQUE (user_id, day_of_week)
);

CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY,
  event_type_id INTEGER NOT NULL REFERENCES booking_event_types(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  guest_name TEXT NOT NULL,
  guest_email TEXT NOT NULL,
  guest_notes TEXT NOT NULL DEFAULT '',
  guest_timezone TEXT NOT NULL DEFAULT 'UTC',
  start_time_utc INTEGER NOT NULL,
  end_time_utc INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'cancelled')),
  cancel_token TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_booking_event_types_user ON booking_event_types(user_id);
CREATE INDEX IF NOT EXISTS idx_booking_availability_user ON booking_availability(user_id, day_of_week);
CREATE INDEX IF NOT EXISTS idx_bookings_user_time ON bookings(user_id, start_time_utc, end_time_utc, status);
CREATE INDEX IF NOT EXISTS idx_bookings_event_type ON bookings(event_type_id, start_time_utc);
