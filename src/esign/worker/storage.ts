// Hybrid PDF storage adapter for Contracts & E-Sign:
//   1. Native Cloudflare R2 binding (`env.DOCS_BUCKET`, key prefix `r2:`) — up to 15 MB
//   2. Configured OpenInbox R2 S3 storage (`r2s3:`) — up to 15 MB
//   3. Safe D1 chunked base64 fallback (`d1:`) — up to 1.5 MB (works before R2 is manually bound)
import { Buffer } from 'node:buffer';
import type { Env } from '../../worker/env';
import { all, run } from '../../worker/db/db';
import { loadSettings } from '../../worker/db/settings';
import { badRequest } from '../../worker/lib/errors';
import { r2Store } from '../../worker/storage';

export const MAX_R2_PDF_BYTES = 15 * 1024 * 1024; // 15 MB on R2
export const MAX_D1_FALLBACK_PDF_BYTES = Math.floor(1.5 * 1024 * 1024); // 1.5 MB on D1 fallback
const CHUNK_CHAR_SIZE = 500_000; // safely well under D1's 2 MB value limit

export function storageKindOf(fileKey: string): 'r2' | 'r2_s3' | 'd1' {
  if (fileKey.startsWith('r2:')) return 'r2';
  if (fileKey.startsWith('r2s3:')) return 'r2_s3';
  return 'd1';
}

export async function putPdfFile(env: Env, relativeKey: string, bytes: Uint8Array, contentType = 'application/pdf'): Promise<string> {
  if (env.DOCS_BUCKET) {
    if (bytes.byteLength > MAX_R2_PDF_BYTES) throw badRequest('File exceeds the 15 MB limit.');
    await env.DOCS_BUCKET.put(relativeKey, bytes, { httpMetadata: { contentType } });
    return `r2:${relativeKey}`;
  }

  const settings = await loadSettings(env.DB);
  const s3 = await r2Store(env, settings);
  if (s3) {
    if (bytes.byteLength > MAX_R2_PDF_BYTES) throw badRequest('File exceeds the 15 MB limit.');
    await s3.put(relativeKey, bytes, contentType);
    return `r2s3:${relativeKey}`;
  }

  // Safe D1 chunked fallback for files under 1.5 MB when DOCS_BUCKET is not yet bound.
  if (bytes.byteLength > MAX_D1_FALLBACK_PDF_BYTES) {
    throw badRequest('File is larger than 1.5 MB. Bind the DOCS_BUCKET R2 bucket in Cloudflare to store larger files.');
  }
  const fullKey = `d1:${relativeKey}`;
  const b64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  const stmts: D1PreparedStatement[] = [env.DB.prepare('DELETE FROM signature_file_chunks WHERE file_key = ?').bind(fullKey)];
  for (let i = 0, part = 0; i < b64.length; i += CHUNK_CHAR_SIZE, part++) {
    stmts.push(
      env.DB
        .prepare('INSERT INTO signature_file_chunks (file_key, chunk_index, data_b64) VALUES (?, ?, ?)')
        .bind(fullKey, part, b64.slice(i, i + CHUNK_CHAR_SIZE)),
    );
  }
  await env.DB.batch(stmts);
  return fullKey;
}

export async function getPdfFile(env: Env, fileKey: string): Promise<Uint8Array | null> {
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
    'SELECT data_b64 FROM signature_file_chunks WHERE file_key = ? ORDER BY chunk_index ASC',
    fileKey,
  );
  if (!rows.length) return null;
  return new Uint8Array(Buffer.from(rows.map((r) => r.data_b64).join(''), 'base64'));
}

export async function deletePdfFile(env: Env, fileKey: string): Promise<void> {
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
  await run(env.DB, 'DELETE FROM signature_file_chunks WHERE file_key = ?', fileKey);
}
