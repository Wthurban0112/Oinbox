// Self-initializing D1 schema safeguard for per-domain company branding so live deployments
// update cleanly on first request without requiring manual wrangler CLI migrations.

export async function ensureBrandingTables(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS domain_branding (
        domain_id INTEGER PRIMARY KEY REFERENCES domains (id) ON DELETE CASCADE,
        company_name TEXT NOT NULL DEFAULT '',
        public_base_url TEXT NOT NULL DEFAULT '',
        logo_mime TEXT,
        logo_data TEXT,
        updated_at INTEGER NOT NULL
      )`,
    )
    .run()
    .catch(() => undefined);

  // Safely add public_base_url to existing live deployments that already created domain_branding.
  const { results } = await db.prepare('PRAGMA table_info(domain_branding)').all<{ name: string }>().catch(() => ({ results: [] as { name: string }[] }));
  const cols = new Set((results ?? []).map((r) => r.name));
  if (cols.size > 0 && !cols.has('public_base_url')) {
    await db
      .prepare("ALTER TABLE domain_branding ADD COLUMN public_base_url TEXT NOT NULL DEFAULT ''")
      .run()
      .catch(() => undefined);
  }
}
