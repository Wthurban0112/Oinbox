// Self-initializing D1 schema safeguard for mailbox brand columns & crm_contacts.
// Ensures live Cloudflare Worker deployments update cleanly without manual CLI steps.
export async function ensureCrmTables(db: D1Database): Promise<void> {
  const { results } = await db.prepare('PRAGMA table_info(mailboxes)').all<{ name: string }>();
  if (results?.length) {
    const cols = new Set(results.map((c) => c.name));
    if (!cols.has('brand_label')) {
      await db.prepare('ALTER TABLE mailboxes ADD COLUMN brand_label TEXT').run().catch(() => undefined);
    }
    if (!cols.has('brand_color')) {
      await db
        .prepare("ALTER TABLE mailboxes ADD COLUMN brand_color TEXT NOT NULL DEFAULT '#3b82f6'")
        .run()
        .catch(() => undefined);
    }
  }

  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS crm_contacts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        email TEXT NOT NULL,
        full_name TEXT,
        company TEXT,
        phone TEXT,
        tags TEXT,
        private_notes TEXT,
        updated_at TEXT NOT NULL
      )`,
    ),
    db.prepare(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_contacts_user_email ON crm_contacts(user_id, email)',
    ),
    db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_crm_contacts_user_updated ON crm_contacts(user_id, updated_at DESC)',
    ),
  ]);
}
