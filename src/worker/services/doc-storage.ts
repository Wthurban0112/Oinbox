// Document storage adapter for E-Signature PDFs and Audit Certificates.
// Priority:
//   1. Native Cloudflare R2 binding (`env.DOCS_R2`)
//   2. Configured OpenInbox R2 S3 storage (`Admin -> Integrations -> Attachments`)
//   3. D1 fallback (`raw_messages` via D1BlobStore) for PDFs <= 950 KB
import type { Env } from '../env';
import { loadSettings } from '../db/settings';
import { D1BlobStore, r2Store } from '../storage';

export type DocStorageBackend = 'r2_binding' | 'r2_s3' | 'd1';

export async function putDocument(
  env: Env,
  key: string,
  bytes: Uint8Array,
  contentType = 'application/pdf',
): Promise<DocStorageBackend> {
  if (env.DOCS_R2) {
    await env.DOCS_R2.put(key, bytes, { httpMetadata: { contentType } });
    return 'r2_binding';
  }
  const settings = await loadSettings(env.DB);
  const r2 = await r2Store(env, settings);
  if (r2) {
    await r2.put(key, bytes, contentType);
    return 'r2_s3';
  }
  const d1 = new D1BlobStore(env.DB);
  await d1.put(key, bytes);
  return 'd1';
}

export async function getDocument(
  env: Env,
  backend: DocStorageBackend,
  key: string,
): Promise<Uint8Array | null> {
  if (backend === 'r2_binding') {
    if (!env.DOCS_R2) return null;
    const obj = await env.DOCS_R2.get(key);
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }
  if (backend === 'r2_s3') {
    const settings = await loadSettings(env.DB);
    const r2 = await r2Store(env, settings);
    return r2 ? r2.get(key) : null;
  }
  return new D1BlobStore(env.DB).get(key);
}

export async function deleteDocument(
  env: Env,
  backend: DocStorageBackend,
  key: string,
): Promise<void> {
  if (backend === 'r2_binding') {
    if (env.DOCS_R2) await env.DOCS_R2.delete(key);
    return;
  }
  if (backend === 'r2_s3') {
    const settings = await loadSettings(env.DB);
    const r2 = await r2Store(env, settings);
    if (r2) await r2.delete([key]);
    return;
  }
  await new D1BlobStore(env.DB).delete([key]);
}
