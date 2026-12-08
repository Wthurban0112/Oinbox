// Hybrid static attachment storage adapter for Booking Event Types:
//   1. Native Cloudflare R2 binding (`env.DOCS_BUCKET`, key prefix `r2:`) — up to 5 MB total
//   2. Configured OpenInbox R2 S3 storage (`r2s3:`) — up to 5 MB total
//   3. Safe D1 chunked base64 fallback (`d1:`) in `booking_file_chunks` — up to 1 MB per file when R2 is unbound
import { Buffer } from 'node:buffer';
import type { Env } from '../../worker/env';
import { all, run } from '../../worker/db/db';
import { loadSettings } from '../../worker/db/settings';
import { badRequest } from '../../worker/lib/errors';
import { r2Store } from '../../worker/storage';
import { MAX_BOOKING_EVENT_ATTACHMENTS_BYTES } from '../shared/types';

export const MAX_D1_FALLBACK_BOOKING_FILE_BYTES = 1 * 1024 * 1024; // 1 MB D1 fallback limit
const CHUNK_CHAR_SIZE = 500_000;

const ALLOWED_EXT_TO_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

const ALLOWED_MIMES = new Set<string>(Object.values(ALLOWED_EXT_TO_MIME));

export function sanitizeAttachmentFilename(raw: string): string {
  const base = raw.trim().replace(/[/\\]+/g, '_').replace(/[^a-zA-Z0-9._ -]+/g, '_').replace(/\s+/g, ' ').trim();
  const safe = base.slice(0, 140) || 'attachment.pdf';
  return safe;
}

export function validateBookingAttachmentType(filename: string, rawMime: string): string {
  const ext = (filename.split('.').pop() ?? '').toLowerCase();
  const normalizedMime = rawMime.split(';')[0].trim().toLowerCase();
  if (ALLOWED_MIMES.has(normalizedMime)) return normalizedMime;
  if (ext in ALLOWED_EXT_TO_MIME) return ALLOWED_EXT_TO_MIME[ext];
  throw badRequest('Unsupported file type. Upload PDF, DOCX, DOC, PNG, JPG, or WEBP files.');
}

export async function putBookingAttachmentFile(
  env: Env,
  relativeKey: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<string> {
  if (!bytes.byteLength) throw badRequest('Uploaded file is empty.');
  if (bytes.byteLength > MAX_BOOKING_EVENT_ATTACHMENTS_BYTES) {
    throw badRequest('File exceeds the 5 MB total attachment limit.');
  }

  if (env.DOCS_BUCKET) {
    await env.DOCS_BUCKET.put(relativeKey, bytes, { httpMetadata: { contentType } });
    return `r2:${relativeKey}`;
  }

  const settings = await loadSettings(env.DB);
  const s3 = await r2Store(env, settings);
  if (s3) {
    await s3.put(relativeKey, bytes, contentType);
    return `r2s3:${relativeKey}`;
  }

  if (bytes.byteLength > MAX_D1_FALLBACK_BOOKING_FILE_BYTES) {
    throw badRequest('Files over 1 MB require the DOCS_BUCKET R2 binding in Cloudflare.');
  }

  const fullKey = `d1:${relativeKey}`;
  const b64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  const stmts: D1PreparedStatement[] = [env.DB.prepare('DELETE FROM booking_file_chunks WHERE file_key = ?').bind(fullKey)];
  for (let i = 0, part = 0; i < b64.length; i += CHUNK_CHAR_SIZE, part++) {
    stmts.push(
      env.DB
        .prepare('INSERT INTO booking_file_chunks (file_key, chunk_index, data_b64) VALUES (?, ?, ?)')
        .bind(fullKey, part, b64.slice(i, i + CHUNK_CHAR_SIZE)),
    );
  }
  await env.DB.batch(stmts);
  return fullKey;
}

export async function getBookingAttachmentFile(env: Env, fileKey: string): Promise<Uint8Array | null> {
  if (fileKey.startsWith('r2:')) {
    if (!env.DOCS_BUCKET) return null;
    const obj = await env.DOCS_BUCKET.get(fileKey.slice(3));
    return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
  }
  if (fileKey.startsWith('r2s3:')) {
    const settings = await loadSettings(env.DB);
    const s3 = await r2Store(env, settings);
    return s3 ? s3.get(fileKey.slice(5)) : null;
  }
  const rows = await all<{ data_b64: string }>(
    env.DB,
    'SELECT data_b64 FROM booking_file_chunks WHERE file_key = ? ORDER BY chunk_index ASC',
    fileKey,
  );
  if (!rows.length) return null;
  return new Uint8Array(Buffer.from(rows.map((r) => r.data_b64).join(''), 'base64'));
}

export async function deleteBookingAttachmentFile(env: Env, fileKey: string): Promise<void> {
  if (fileKey.startsWith('r2:')) {
    if (env.DOCS_BUCKET) await env.DOCS_BUCKET.delete(fileKey.slice(3));
    return;
  }
  if (fileKey.startsWith('r2s3:')) {
    const settings = await loadSettings(env.DB);
    const s3 = await r2Store(env, settings);
    if (s3) await s3.delete([fileKey.slice(5)]);
    return;
  }
  await run(env.DB, 'DELETE FROM booking_file_chunks WHERE file_key = ?', fileKey);
}
