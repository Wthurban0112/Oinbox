// Self-initializing D1 schema safeguard for custom_folders and threads.folder_id.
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
