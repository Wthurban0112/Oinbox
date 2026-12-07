import { ensureBookingTables } from '../../booking/worker/schema';

// Applies the bundled D1 migrations from inside the Worker, so a deploy works whichever command
// built it (the Deploy button's `npm run deploy`, the dashboard's plain `npx wrangler deploy`, or
// Sync upstream). It keeps wrangler's own bookkeeping table, so `wrangler d1 migrations apply`
// and the Worker never apply a migration twice.
const files = import.meta.glob<string>('./migrations/*.sql', { query: '?raw', import: 'default', eager: true });

export const MIGRATIONS = Object.entries(files)
  .map(([path, sql]) => ({ name: path.slice(path.lastIndexOf('/') + 1), sql }))
  .sort((a, b) => a.name.localeCompare(b.name));

// The same definition wrangler uses.
const TABLE = `CREATE TABLE IF NOT EXISTS d1_migrations(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
)`;

let done: Promise<void> | null = null;

// Once per isolate: one D1 round trip when nothing is pending.
export function ensureMigrated(db: D1Database): Promise<void> {
  return (done ??= migrate(db)
    .then(() => ensureAiColumns(db))
    .then(() => ensureBookingTables(db))
    .then(() => ensureEsignTables(db))
    .then(
      () => undefined,
      (e) => {
        done = null;
        throw e;
      },
    ));
}

// Backwards-compatible safeguard for existing live D1 databases: ensure AI columns and tables
// exist even if d1_migrations bookkeeping was out of sync with the table schema.
export async function ensureAiColumns(db: D1Database): Promise<void> {
  const { results } = await db.prepare('PRAGMA table_info(mailboxes)').all<{ name: string }>();
  if (!results?.length) return;
  const cols = new Set(results.map((c) => c.name));
  if (!cols.has('ai_auto_draft_enabled')) {
    await db.prepare('ALTER TABLE mailboxes ADD COLUMN ai_auto_draft_enabled INTEGER NOT NULL DEFAULT 0').run().catch(() => undefined);
  }
  if (!cols.has('custom_ai_prompt')) {
    await db.prepare("ALTER TABLE mailboxes ADD COLUMN custom_ai_prompt TEXT NOT NULL DEFAULT ''").run().catch(() => undefined);
  }
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS ai_providers (
        id INTEGER PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('cloudflare', 'openai', 'anthropic', 'gemini', 'openrouter', 'custom')),
        name TEXT NOT NULL,
        model TEXT NOT NULL,
        config TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown', 'connected', 'error')),
        last_error TEXT,
        checked_at INTEGER,
        priority INTEGER NOT NULL DEFAULT 0,
        is_default INTEGER NOT NULL DEFAULT 0,
        daily_limit INTEGER,
        monthly_limit INTEGER,
        created_at INTEGER NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS ai_usage (
        provider_id INTEGER NOT NULL,
        day TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (provider_id, day)
      )`,
    ),
  ]);
}

// Self-initializing safeguard for e-signature tables on existing live D1 databases.
export async function ensureEsignTables(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS signature_templates (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        template_kind TEXT NOT NULL DEFAULT 'uploaded' CHECK (template_kind IN ('builtin_nda', 'uploaded')),
        storage_backend TEXT NOT NULL DEFAULT 'r2_binding' CHECK (storage_backend IN ('r2_binding', 'r2_s3', 'd1')),
        pdf_key TEXT,
        pdf_sha256 TEXT,
        fields_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS signature_requests (
        id INTEGER PRIMARY KEY,
        envelope_id TEXT NOT NULL UNIQUE,
        token TEXT NOT NULL UNIQUE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
        thread_id INTEGER,
        title TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        sender_name TEXT NOT NULL,
        sender_email TEXT NOT NULL,
        signer_name TEXT NOT NULL,
        signer_email TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'viewed', 'signed', 'voided', 'expired')),
        storage_backend TEXT NOT NULL CHECK (storage_backend IN ('r2_binding', 'r2_s3', 'd1')),
        original_pdf_key TEXT NOT NULL,
        original_sha256 TEXT NOT NULL,
        signed_pdf_key TEXT,
        signed_sha256 TEXT,
        certificate_sha256 TEXT,
        signature_type TEXT CHECK (signature_type IN ('drawn', 'typed')),
        signature_text TEXT,
        signer_ip TEXT,
        signer_user_agent TEXT,
        signed_at INTEGER,
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS signature_audit_events (
        id INTEGER PRIMARY KEY,
        request_id INTEGER NOT NULL REFERENCES signature_requests(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL CHECK (event_type IN ('created', 'sent', 'viewed', 'signed', 'completed', 'voided')),
        actor_name TEXT NOT NULL,
        actor_email TEXT NOT NULL,
        ip_address TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT '',
        document_sha256 TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      )`,
    ),
  ]);
}

async function appliedNames(db: D1Database): Promise<Set<string>> {
  const [, rows] = await db.batch<{ name: string }>([db.prepare(TABLE), db.prepare('SELECT name FROM d1_migrations')]);
  return new Set(rows.results.map((r) => r.name));
}

export async function migrate(db: D1Database): Promise<string[]> {
  const applied = await appliedNames(db);
  const ran: string[] = [];
  for (const m of MIGRATIONS) {
    if (applied.has(m.name)) continue;
    try {
      // One batch is one transaction: the schema change and its bookkeeping row land together.
      await db.batch([...splitSql(m.sql).map((s) => db.prepare(s)), db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').bind(m.name)]);
      ran.push(m.name);
    } catch (e) {
      // Another isolate may have applied it at the same moment.
      if (!(await appliedNames(db)).has(m.name)) {
        throw new Error(`Database migration ${m.name} failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
      }
    }
  }
  return ran;
}

// Splits a migration file into statements: on top-level semicolons, outside quotes and comments,
// keeping CREATE TRIGGER ... BEGIN ... END; together.
export function splitSql(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = sql.indexOf(ch, i + 1);
      i = end === -1 ? sql.length : end;
    } else if (ch === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
    } else if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 1;
    } else if (ch === ';') {
      const stmt = sql.slice(start, i).trim();
      const code = stripComments(stmt);
      if (/^CREATE\s+(TEMP\w*\s+)?TRIGGER\b/i.test(code) && !/\bEND$/i.test(code)) continue;
      if (code) out.push(stmt);
      start = i + 1;
    }
  }
  const rest = stripComments(sql.slice(start).trim());
  if (rest) out.push(sql.slice(start).trim());
  return out;
}

function stripComments(s: string): string {
  return s
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .trim();
}
