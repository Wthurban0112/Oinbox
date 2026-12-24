// Self-initializing D1 schema for the booking module.
// Mirrors src/worker/db/migrations/0012_scheduling.sql and 0015_booking_attachments_esign.sql
// using CREATE TABLE IF NOT EXISTS + PRAGMA table_info column checks so live D1 databases work
// immediately on auto-deploy without manual CLI migration steps.

export async function ensureBookingTables(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS booking_event_types (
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
        attachments_json TEXT NOT NULL DEFAULT '[]',
        linked_signature_template_id TEXT,
        sender_mode TEXT NOT NULL DEFAULT 'user' CHECK (sender_mode IN ('user', 'company')),
        company_sender_prefix TEXT NOT NULL DEFAULT 'booking+invite',
        tracking_script TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE (user_id, slug)
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS booking_availability (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
        start_time TEXT NOT NULL DEFAULT '09:00',
        end_time TEXT NOT NULL DEFAULT '17:00',
        is_enabled INTEGER NOT NULL DEFAULT 1,
        intervals_json TEXT NOT NULL DEFAULT '[]',
        buffer_minutes INTEGER NOT NULL DEFAULT 0,
        UNIQUE (user_id, day_of_week)
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS bookings (
        id INTEGER PRIMARY KEY,
        event_type_id INTEGER REFERENCES booking_event_types(id) ON DELETE SET NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        mailbox_id INTEGER REFERENCES mailboxes(id) ON DELETE SET NULL,
        custom_title TEXT,
        custom_location TEXT,
        custom_duration_minutes INTEGER,
        guest_name TEXT NOT NULL,
        guest_email TEXT NOT NULL,
        guest_notes TEXT NOT NULL DEFAULT '',
        guest_timezone TEXT NOT NULL DEFAULT 'UTC',
        additional_guests TEXT NOT NULL DEFAULT '[]',
        sender_mode TEXT NOT NULL DEFAULT 'user',
        company_sender_prefix TEXT NOT NULL DEFAULT 'booking+invite',
        start_time_utc INTEGER NOT NULL,
        end_time_utc INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'cancelled')),
        cancel_token TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS booking_file_chunks (
        file_key TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        data_b64 TEXT NOT NULL,
        PRIMARY KEY (file_key, chunk_index)
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS booking_invite_logs (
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
      )`,
    ),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_booking_event_types_user ON booking_event_types(user_id)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_booking_availability_user ON booking_availability(user_id, day_of_week)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_bookings_user_time ON bookings(user_id, start_time_utc, end_time_utc, status)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_bookings_event_type ON bookings(event_type_id, start_time_utc)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_booking_invite_logs_user_recipient ON booking_invite_logs(user_id, recipient_email, last_sent_at DESC)'),
  ]);

  // Backwards-compatible column safeguard for existing live D1 databases.
  const { results } = await db.prepare('PRAGMA table_info(booking_event_types)').all<{ name: string }>();
  if (results?.length) {
    const cols = new Set(results.map((c) => c.name));
    if (!cols.has('attachments_json')) {
      await db
        .prepare("ALTER TABLE booking_event_types ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'")
        .run()
        .catch(() => undefined);
    }
    if (!cols.has('linked_signature_template_id')) {
      await db
        .prepare('ALTER TABLE booking_event_types ADD COLUMN linked_signature_template_id TEXT')
        .run()
        .catch(() => undefined);
    }
    if (!cols.has('sender_mode')) {
      await db
        .prepare("ALTER TABLE booking_event_types ADD COLUMN sender_mode TEXT NOT NULL DEFAULT 'user'")
        .run()
        .catch(() => undefined);
    }
    if (!cols.has('company_sender_prefix')) {
      await db
        .prepare("ALTER TABLE booking_event_types ADD COLUMN company_sender_prefix TEXT NOT NULL DEFAULT 'booking+invite'")
        .run()
        .catch(() => undefined);
    }
    if (!cols.has('tracking_script')) {
      await db
        .prepare('ALTER TABLE booking_event_types ADD COLUMN tracking_script TEXT')
        .run()
        .catch(() => undefined);
    }
  }

  // Backfill additional_guests, sender identity, and direct calendar invite columns on existing live bookings tables.
  const bookingInfo = await db.prepare('PRAGMA table_info(bookings)').all<{ name: string }>();
  if (bookingInfo.results?.length) {
    const bCols = new Set(bookingInfo.results.map((c) => c.name));
    if (!bCols.has('additional_guests')) {
      await db
        .prepare("ALTER TABLE bookings ADD COLUMN additional_guests TEXT NOT NULL DEFAULT '[]'")
        .run()
        .catch(() => undefined);
    }
    if (!bCols.has('sender_mode')) {
      await db
        .prepare("ALTER TABLE bookings ADD COLUMN sender_mode TEXT NOT NULL DEFAULT 'user'")
        .run()
        .catch(() => undefined);
    }
    if (!bCols.has('company_sender_prefix')) {
      await db
        .prepare("ALTER TABLE bookings ADD COLUMN company_sender_prefix TEXT NOT NULL DEFAULT 'booking+invite'")
        .run()
        .catch(() => undefined);
    }
    if (!bCols.has('mailbox_id')) {
      await db
        .prepare('ALTER TABLE bookings ADD COLUMN mailbox_id INTEGER')
        .run()
        .catch(() => undefined);
    }
    if (!bCols.has('custom_title')) {
      await db
        .prepare('ALTER TABLE bookings ADD COLUMN custom_title TEXT')
        .run()
        .catch(() => undefined);
    }
    if (!bCols.has('custom_location')) {
      await db
        .prepare('ALTER TABLE bookings ADD COLUMN custom_location TEXT')
        .run()
        .catch(() => undefined);
    }
    if (!bCols.has('custom_duration_minutes')) {
      await db
        .prepare('ALTER TABLE bookings ADD COLUMN custom_duration_minutes INTEGER')
        .run()
        .catch(() => undefined);
    }
  }

  // Backfill intervals_json and buffer_minutes on existing live booking_availability tables.
  const availInfo = await db.prepare('PRAGMA table_info(booking_availability)').all<{ name: string }>();
  if (availInfo.results?.length) {
    const aCols = new Set(availInfo.results.map((c) => c.name));
    if (!aCols.has('intervals_json')) {
      await db
        .prepare("ALTER TABLE booking_availability ADD COLUMN intervals_json TEXT NOT NULL DEFAULT '[]'")
        .run()
        .catch(() => undefined);
    }
    if (!aCols.has('buffer_minutes')) {
      await db
        .prepare('ALTER TABLE booking_availability ADD COLUMN buffer_minutes INTEGER NOT NULL DEFAULT 0')
        .run()
        .catch(() => undefined);
    }
  }

  // Backfill bookings_hostname on existing live domains tables.
  const domainInfo = await db.prepare('PRAGMA table_info(domains)').all<{ name: string }>();
  if (domainInfo.results?.length) {
    const dCols = new Set(domainInfo.results.map((c) => c.name));
    if (!dCols.has('bookings_hostname')) {
      await db
        .prepare('ALTER TABLE domains ADD COLUMN bookings_hostname TEXT')
        .run()
        .catch(() => undefined);
    }
  }

  // Backfill booking_tracking_script on existing live mailboxes tables.
  const mailboxInfo = await db.prepare('PRAGMA table_info(mailboxes)').all<{ name: string }>();
  if (mailboxInfo.results?.length) {
    const mCols = new Set(mailboxInfo.results.map((c) => c.name));
    if (!mCols.has('booking_tracking_script')) {
      await db
        .prepare('ALTER TABLE mailboxes ADD COLUMN booking_tracking_script TEXT')
        .run()
        .catch(() => undefined);
    }
  }
}
