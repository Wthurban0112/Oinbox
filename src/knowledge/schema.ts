// Self-initializing D1 schema safeguard for ai_knowledge_snippets.
// Ensures live Cloudflare Worker deployments create the table cleanly on first request.
export async function ensureKnowledgeTables(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS ai_knowledge_snippets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        mailbox_id TEXT NOT NULL,
        title TEXT NOT NULL,
        keywords TEXT,
        content TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      )`,
    ),
    db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_ai_knowledge_mailbox_active ON ai_knowledge_snippets(mailbox_id, is_active, created_at DESC)',
    ),
    db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_ai_knowledge_user_mailbox ON ai_knowledge_snippets(user_id, mailbox_id, created_at DESC)',
    ),
  ]);
}
