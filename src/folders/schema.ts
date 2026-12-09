// Self-initializing D1 schema safeguard for custom_folders, threads.folder_id, and folder_routing_rules.
// Ensures live Cloudflare Worker deployments upgrade cleanly without manual CLI commands.
export async function ensureFolderTables(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS custom_folders (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        mailbox_id TEXT,
        name TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#64748b',
        created_at TEXT NOT NULL
      )`,
    ),
    db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_custom_folders_user_mailbox ON custom_folders(user_id, mailbox_id, created_at ASC)',
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS folder_routing_rules (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        mailbox_id TEXT,
        folder_id TEXT NOT NULL,
        name TEXT NOT NULL,
        match_field TEXT NOT NULL CHECK (match_field IN ('sender_email', 'sender_domain', 'subject', 'body_or_subject')),
        match_operator TEXT NOT NULL CHECK (match_operator IN ('contains', 'equals', 'ends_with')),
        match_value TEXT NOT NULL,
        mark_as_read INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`,
    ),
    db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_folder_rules_user_priority ON folder_routing_rules(user_id, is_active, priority ASC, created_at ASC)',
    ),
    db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_folder_rules_folder ON folder_routing_rules(folder_id)',
    ),
  ]);

  const { results } = await db.prepare('PRAGMA table_info(threads)').all<{ name: string }>();
  if (results?.length) {
    const cols = new Set(results.map((c) => c.name));
    if (!cols.has('folder_id')) {
      await db
        .prepare('ALTER TABLE threads ADD COLUMN folder_id TEXT DEFAULT NULL')
        .run()
        .catch(() => undefined);
    }
    await db
      .prepare('CREATE INDEX IF NOT EXISTS idx_threads_folder_id ON threads(mailbox_id, folder_id, last_message_at DESC)')
      .run()
      .catch(() => undefined);
  }
}
