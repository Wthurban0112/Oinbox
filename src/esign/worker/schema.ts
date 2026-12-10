// Self-initializing D1 schema for the Contracts & E-Sign module.
// Mirrors migrations 0013_esign.sql and 0014_esign_multiparty.sql safely using
// CREATE TABLE IF NOT EXISTS and PRAGMA table_info column checks so live D1 databases
// upgrade automatically on first request without manual CLI migration steps.

export async function ensureEsignTables(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS signature_templates (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        file_key TEXT NOT NULL,
        fields_json TEXT NOT NULL DEFAULT '[]',
        post_sign_attachment_key TEXT,
        post_sign_attachment_name TEXT,
        post_sign_attachment_content_type TEXT,
        post_sign_delivery_mode TEXT NOT NULL DEFAULT 'separate_attachment' CHECK (post_sign_delivery_mode IN ('separate_attachment', 'merge_into_pdf')),
        post_sign_booking_url TEXT,
        post_sign_message TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS signature_requests (
        id INTEGER PRIMARY KEY,
        template_id INTEGER NOT NULL REFERENCES signature_templates(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
        signer_name TEXT NOT NULL,
        signer_email TEXT NOT NULL,
        signing_token TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'viewed', 'completed', 'declined')),
        signed_file_key TEXT,
        document_hash_sha256 TEXT,
        audit_log_json TEXT NOT NULL DEFAULT '[]',
        bcc_emails TEXT,
        viewed_at INTEGER,
        completed_at INTEGER,
        created_at INTEGER NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS signature_request_signers (
        id INTEGER PRIMARY KEY,
        request_id INTEGER NOT NULL REFERENCES signature_requests(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('recipient', 'sender')),
        signing_order INTEGER NOT NULL DEFAULT 1,
        signer_name TEXT NOT NULL,
        signer_email TEXT NOT NULL,
        signing_token TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('waiting', 'pending', 'viewed', 'signed', 'declined')),
        submissions_json TEXT NOT NULL DEFAULT '[]',
        signer_ip TEXT,
        signer_user_agent TEXT,
        viewed_at INTEGER,
        signed_at INTEGER,
        created_at INTEGER NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS signature_file_chunks (
        file_key TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        data_b64 TEXT NOT NULL,
        PRIMARY KEY (file_key, chunk_index)
      )`,
    ),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_signature_templates_user ON signature_templates(user_id, created_at DESC)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_signature_requests_user ON signature_requests(user_id, created_at DESC)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_signature_requests_token ON signature_requests(signing_token)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_sig_req_signers_req ON signature_request_signers(request_id, signing_order ASC)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_sig_req_signers_token ON signature_request_signers(signing_token)'),
  ]);

  // Backfill new columns on existing live signature_templates tables if 0013 ran before 0014.
  const { results } = await db.prepare('PRAGMA table_info(signature_templates)').all<{ name: string }>();
  if (results?.length) {
    const cols = new Set(results.map((c) => c.name));
    const alters: Array<[string, string]> = [
      ['post_sign_attachment_key', 'ALTER TABLE signature_templates ADD COLUMN post_sign_attachment_key TEXT'],
      ['post_sign_attachment_name', 'ALTER TABLE signature_templates ADD COLUMN post_sign_attachment_name TEXT'],
      ['post_sign_attachment_content_type', 'ALTER TABLE signature_templates ADD COLUMN post_sign_attachment_content_type TEXT'],
      [
        'post_sign_delivery_mode',
        "ALTER TABLE signature_templates ADD COLUMN post_sign_delivery_mode TEXT NOT NULL DEFAULT 'separate_attachment' CHECK (post_sign_delivery_mode IN ('separate_attachment', 'merge_into_pdf'))",
      ],
      ['post_sign_booking_url', 'ALTER TABLE signature_templates ADD COLUMN post_sign_booking_url TEXT'],
      ['post_sign_message', "ALTER TABLE signature_templates ADD COLUMN post_sign_message TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [col, sql] of alters) {
      if (!cols.has(col)) {
        await db.prepare(sql).run().catch(() => undefined);
      }
    }
  }

  // Backfill bcc_emails on existing live signature_requests tables.
  const reqInfo = await db.prepare('PRAGMA table_info(signature_requests)').all<{ name: string }>();
  if (reqInfo.results?.length) {
    const reqCols = new Set(reqInfo.results.map((c) => c.name));
    if (!reqCols.has('bcc_emails')) {
      await db.prepare('ALTER TABLE signature_requests ADD COLUMN bcc_emails TEXT').run().catch(() => undefined);
    }
  }

  // Backfill default_document_bcc on existing live mailboxes tables.
  const mbInfo = await db.prepare('PRAGMA table_info(mailboxes)').all<{ name: string }>();
  if (mbInfo.results?.length) {
    const mbCols = new Set(mbInfo.results.map((c) => c.name));
    if (!mbCols.has('default_document_bcc')) {
      await db.prepare('ALTER TABLE mailboxes ADD COLUMN default_document_bcc TEXT').run().catch(() => undefined);
    }
  }
}
