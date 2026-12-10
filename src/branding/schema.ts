// Self-initializing D1 schema safeguard for per-domain company branding so live deployments
// update cleanly on first request without requiring manual wrangler CLI migrations.

export async function ensureBrandingTables(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS domain_branding (
        domain_id INTEGER PRIMARY KEY REFERENCES domains (id) ON DELETE CASCADE,
        company_name TEXT NOT NULL DEFAULT '',
        logo_mime TEXT,
        logo_data TEXT,
        updated_at INTEGER NOT NULL
      )`,
    )
    .run()
    .catch(() => undefined);
}
