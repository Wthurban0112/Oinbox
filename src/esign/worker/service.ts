// Multi-tenant DocuSeal-style Contracts & E-Sign service.
// Supports single-signer & two-party (dual-company) sequential signing,
// template-level Post-Signing Packet delivery (separate attachment or PDF merge),
// Chain-to-Booking kickoff CTA, and strict user_id / mailbox_id isolation.
import { Buffer } from 'node:buffer';
import type { Env } from '../../worker/env';
import type { SessionUser } from '../../worker/types';
import { all, first, run } from '../../worker/db/db';
import { loadSettings } from '../../worker/db/settings';
import { accessibleMailboxes, assertMailbox } from '../../worker/auth/access';
import { randomToken } from '../../worker/lib/crypto';
import { badRequest, conflict, notFound } from '../../worker/lib/errors';
import { newId } from '../../worker/lib/ids';
import { parseJson } from '../../worker/lib/json';
import { isValidAddress, normalizeAddress } from '../../worker/mail/address';
import { escapeHtml } from '../../worker/mail/html';
import { sendTransactionalEmail } from '../../worker/services/send';
import type { OutgoingAttachment } from '../../worker/providers/types';
import type {
  AuditLogEntry,
  FieldSubmissionValue,
  PostSignDeliveryMode,
  PublicSigningRequest,
  SignatureField,
  SignatureRequest,
  SignatureRequestSigner,
  SignatureRequestStatus,
  SignatureTemplate,
  SignerRole,
  SignerStatus,
} from '../shared/types';
import { generateStarterNdaPdf, sealPdfWithFieldsAndCertificate, type SealSignerSummary } from './pdf';
import { DEFAULT_POA_DESCRIPTION, DEFAULT_POA_TITLE, generateStarterPoaPdf } from './poa';
import { deletePdfFile, getPdfFile, putPdfFile, storageKindOf } from './storage';
import { logActivity } from '../../activity/logger';
import {
  renderBrandedEmailHeaderHtml,
  resolveDomainBrandForMailbox,
  resolvePublicBaseUrlForMailbox,
  resolvePublicBaseUrlsForMailboxes,
} from '../../branding/service';

interface TemplateRow {
  id: number;
  user_id: number;
  mailbox_id: number;
  title: string;
  description: string;
  file_key: string;
  fields_json: string;
  post_sign_attachment_key: string | null;
  post_sign_attachment_name: string | null;
  post_sign_attachment_content_type: string | null;
  post_sign_delivery_mode: PostSignDeliveryMode | null;
  post_sign_booking_url: string | null;
  post_sign_message: string | null;
  created_at: number;
}

interface RequestRow {
  id: number;
  template_id: number;
  user_id: number;
  mailbox_id: number;
  signer_name: string;
  signer_email: string;
  signing_token: string;
  status: SignatureRequestStatus;
  signed_file_key: string | null;
  document_hash_sha256: string | null;
  audit_log_json: string;
  bcc_emails?: string | null;
  viewed_at: number | null;
  completed_at: number | null;
  created_at: number;
}

function parseBccEmails(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,;\n]+/)) {
    const addr = normalizeAddress(part);
    if (!addr || !isValidAddress(addr) || seen.has(addr)) continue;
    seen.add(addr);
    out.push(addr);
    if (out.length >= 10) break;
  }
  return out;
}

function parseBccEmailsStrict(raw: string | null | undefined): string[] {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of trimmed.split(/[,;\n]+/)) {
    const cleaned = part.trim();
    if (!cleaned) continue;
    const addr = normalizeAddress(cleaned);
    if (!isValidAddress(addr)) throw badRequest(`Invalid BCC email address: "${cleaned}"`);
    if (!seen.has(addr)) {
      seen.add(addr);
      out.push(addr);
      if (out.length >= 10) break;
    }
  }
  return out;
}

interface SignerRow {
  id: number;
  request_id: number;
  role: SignerRole;
  signing_order: number;
  signer_name: string;
  signer_email: string;
  signing_token: string;
  status: SignerStatus;
  submissions_json: string;
  signer_ip: string | null;
  signer_user_agent: string | null;
  viewed_at: number | null;
  signed_at: number | null;
  created_at: number;
}

function publicSignPath(token: string): string {
  return `/sign/${encodeURIComponent(token)}`;
}

function publicSignUrl(appUrl: string | null, token: string): string {
  const path = publicSignPath(token);
  const base = (appUrl ?? '').replace(/\/+$/, '');
  return base ? `${base}${path}` : path;
}

function resolveFullUrl(appUrl: string | null, rawUrl: string | null | undefined): string | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const base = (appUrl ?? '').replace(/\/+$/, '');
  const path = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return base ? `${base}${path}` : path;
}

function sanitizeFields(fields: SignatureField[]): SignatureField[] {
  const validTypes = new Set(['signature', 'initials', 'date', 'text']);
  return fields.slice(0, 100).map((f, idx) => ({
    id: (f.id || `field-${idx + 1}`).trim().slice(0, 64),
    type: validTypes.has(f.type) ? f.type : 'text',
    role: f.role === 'sender' ? 'sender' : 'recipient',
    page: Math.max(1, Math.floor(Number(f.page) || 1)),
    x: Math.max(0, Math.min(0.96, Number(f.x) || 0)),
    y: Math.max(0, Math.min(0.96, Number(f.y) || 0)),
    width: Math.max(0.04, Math.min(1, Number(f.width) || 0.25)),
    height: Math.max(0.02, Math.min(0.5, Number(f.height) || 0.05)),
    label: (f.label || f.type).trim().slice(0, 80),
    required: Boolean(f.required),
  }));
}

function decodeBase64File(inputB64: string): { bytes: Uint8Array; detectedMime: string | null } {
  const dataUrlMatch = /^data:([^;]+);base64,(.+)$/is.exec(inputB64.trim());
  const detectedMime = dataUrlMatch ? dataUrlMatch[1].trim() : null;
  const rawB64 = dataUrlMatch ? dataUrlMatch[2].trim() : inputB64.trim();
  const bytes = new Uint8Array(Buffer.from(rawB64, 'base64'));
  return { bytes, detectedMime };
}

function isPdfBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 100) return false;
  return Buffer.from(bytes.subarray(0, 5)).toString('ascii').startsWith('%PDF-');
}

async function resolveSendableMailbox(
  db: D1Database,
  user: SessionUser,
  mailboxId?: number | null,
): Promise<{ id: number; address: string; displayName: string; defaultDocumentBcc: string | null }> {
  const access = await accessibleMailboxes(db, user);
  const chosenId = mailboxId ?? access.find((a) => a.canSend)?.mailboxId ?? access[0]?.mailboxId;
  if (!chosenId) throw badRequest('You need at least one mailbox before creating contracts.');
  const perm = await assertMailbox(db, user, chosenId);
  if (!perm.canSend) throw badRequest('You do not have permission to send from this mailbox.');
  const row = await first<{ id: number; address: string; display_name: string; default_document_bcc: string | null }>(
    db,
    'SELECT id, address, display_name, default_document_bcc FROM mailboxes WHERE id = ?',
    chosenId,
  );
  if (!row) throw notFound('Mailbox not found.');
  return {
    id: row.id,
    address: row.address,
    displayName: row.display_name || user.name || row.address,
    defaultDocumentBcc: row.default_document_bcc ?? null,
  };
}

// ── Template Manager CRUD ────────────────────────────────────────────────────────────────────

export async function listTemplates(env: Env, user: SessionUser): Promise<SignatureTemplate[]> {
  const rows = await all<TemplateRow & { mailbox_address: string }>(
    env.DB,
    `SELECT t.*, m.address AS mailbox_address
       FROM signature_templates t
       JOIN mailboxes m ON m.id = t.mailbox_id
      WHERE t.user_id = ?
      ORDER BY t.created_at DESC`,
    user.id,
  );
  if (!rows.length) return [];

  const counts = await all<{ template_id: number; cnt: number }>(
    env.DB,
    'SELECT template_id, COUNT(*) AS cnt FROM signature_requests WHERE user_id = ? GROUP BY template_id',
    user.id,
  );
  const countMap = new Map(counts.map((c) => [c.template_id, c.cnt]));

  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    mailboxId: r.mailbox_id,
    mailboxAddress: r.mailbox_address,
    title: r.title,
    description: r.description,
    fileKey: r.file_key,
    storageKind: storageKindOf(r.file_key),
    fields: parseJson<SignatureField[]>(r.fields_json, []),
    pdfUrl: `/api/esign/templates/${r.id}/pdf`,
    requestCount: countMap.get(r.id) ?? 0,
    postSignAttachmentName: r.post_sign_attachment_name ?? null,
    postSignAttachmentContentType: r.post_sign_attachment_content_type ?? null,
    postSignDeliveryMode: r.post_sign_delivery_mode === 'merge_into_pdf' ? 'merge_into_pdf' : 'separate_attachment',
    postSignBookingUrl: r.post_sign_booking_url ?? null,
    postSignMessage: r.post_sign_message ?? '',
    hasPostSignAttachment: Boolean(r.post_sign_attachment_key),
    createdAt: r.created_at,
  }));
}

export async function createTemplate(
  env: Env,
  user: SessionUser,
  input: {
    mailboxId?: number | null;
    title: string;
    description?: string;
    mode: 'upload' | 'starter_nda' | 'starter_poa';
    pdfBase64?: string;
    fields?: SignatureField[];
    governingLaw?: string;
    postSignAttachmentBase64?: string;
    postSignAttachmentName?: string;
    postSignAttachmentContentType?: string;
    postSignDeliveryMode?: PostSignDeliveryMode;
    postSignBookingUrl?: string | null;
    postSignMessage?: string;
  },
): Promise<SignatureTemplate> {
  const mailbox = await resolveSendableMailbox(env.DB, user, input.mailboxId);
  const title = input.title.trim().slice(0, 160);
  if (!title) throw badRequest('Template title is required.');

  let pdfBytes: Uint8Array;
  let initialFields: SignatureField[] = input.fields ? sanitizeFields(input.fields) : [];

  if (input.mode === 'upload') {
    if (!input.pdfBase64?.trim()) throw badRequest('Please upload a PDF file.');
    const { bytes } = decodeBase64File(input.pdfBase64);
    if (!isPdfBytes(bytes)) throw badRequest('Uploaded file must be a valid PDF (%PDF- header missing).');
    pdfBytes = bytes;
  } else if (input.mode === 'starter_poa') {
    const brand = await resolveDomainBrandForMailbox(env.DB, mailbox.id);
    const starter = await generateStarterPoaPdf({
      title,
      senderName: mailbox.displayName,
      senderEmail: mailbox.address,
      governingLaw: input.governingLaw,
      brandName: brand.hasCustomBrand ? brand.companyName : null,
      brandLogoBytes: brand.logoBytes,
      brandLogoMime: brand.logoMime,
    });
    pdfBytes = starter.bytes;
    if (!initialFields.length) initialFields = starter.defaultFields;
  } else {
    const brand = await resolveDomainBrandForMailbox(env.DB, mailbox.id);
    const starter = await generateStarterNdaPdf({
      title,
      senderName: mailbox.displayName,
      senderEmail: mailbox.address,
      governingLaw: input.governingLaw,
      brandName: brand.hasCustomBrand ? brand.companyName : null,
      brandLogoBytes: brand.logoBytes,
      brandLogoMime: brand.logoMime,
    });
    pdfBytes = starter.bytes;
    if (!initialFields.length) initialFields = starter.defaultFields;
  }

  const id = newId();
  const relKey = `esign/templates/${id}.pdf`;
  const fileKey = await putPdfFile(env, relKey, pdfBytes, 'application/pdf');

  const deliveryMode: PostSignDeliveryMode = input.postSignDeliveryMode === 'merge_into_pdf' ? 'merge_into_pdf' : 'separate_attachment';
  let postKey: string | null = null;
  let postName: string | null = null;
  let postMime: string | null = null;

  if (input.postSignAttachmentBase64?.trim()) {
    const { bytes, detectedMime } = decodeBase64File(input.postSignAttachmentBase64);
    if (bytes.byteLength === 0) throw badRequest('Post-signing attachment file is empty.');
    if (deliveryMode === 'merge_into_pdf' && !isPdfBytes(bytes)) {
      throw badRequest('To merge into the final PDF, the post-signing attachment must be a valid PDF file.');
    }
    postName = (input.postSignAttachmentName?.trim() || 'Post_Signing_Packet.pdf').replace(/[/\\]+/g, '_').slice(0, 160);
    postMime = (input.postSignAttachmentContentType?.trim() || detectedMime || (isPdfBytes(bytes) ? 'application/pdf' : 'application/octet-stream')).slice(0, 120);
    postKey = await putPdfFile(env, `esign/templates/${id}-post-sign`, bytes, postMime);
  }

  const bookingUrl = input.postSignBookingUrl?.trim().slice(0, 500) || null;
  const postMsg = (input.postSignMessage ?? '').trim().slice(0, 2000);

  await run(
    env.DB,
    `INSERT INTO signature_templates
      (id, user_id, mailbox_id, title, description, file_key, fields_json,
       post_sign_attachment_key, post_sign_attachment_name, post_sign_attachment_content_type,
       post_sign_delivery_mode, post_sign_booking_url, post_sign_message, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    user.id,
    mailbox.id,
    title,
    (input.description ?? '').trim().slice(0, 2000),
    fileKey,
    JSON.stringify(initialFields),
    postKey,
    postName,
    postMime,
    deliveryMode,
    bookingUrl,
    postMsg,
    Date.now(),
  );

  const list = await listTemplates(env, user);
  const created = list.find((t) => t.id === id);
  if (!created) throw notFound('Template not found.');
  return created;
}

// Idempotently provisions a built-in starter template (Power of Attorney or Mutual NDA) for the
// selected business mailbox without duplicating existing copies owned by the user.
export async function useStarterTemplate(
  env: Env,
  user: SessionUser,
  input: {
    kind: 'starter_nda' | 'starter_poa';
    mailboxId?: number | null;
    governingLaw?: string;
  },
): Promise<{ template: SignatureTemplate; created: boolean }> {
  const mailbox = await resolveSendableMailbox(env.DB, user, input.mailboxId);
  const canonicalTitle = input.kind === 'starter_poa' ? DEFAULT_POA_TITLE : 'Mutual Non-Disclosure Agreement';
  const canonicalDescription =
    input.kind === 'starter_poa'
      ? DEFAULT_POA_DESCRIPTION
      : 'Standard Mutual Non-Disclosure Agreement with pre-mapped Party A & Party B signature fields.';

  const existingTemplates = await listTemplates(env, user);
  const match = existingTemplates.find(
    (t) => t.mailboxId === mailbox.id && t.title.trim().toLowerCase() === canonicalTitle.toLowerCase(),
  );
  if (match) {
    return { template: match, created: false };
  }

  const template = await createTemplate(env, user, {
    mailboxId: mailbox.id,
    title: canonicalTitle,
    description: canonicalDescription,
    mode: input.kind,
    governingLaw: input.governingLaw,
  });
  return { template, created: true };
}

export async function updateTemplate(
  env: Env,
  user: SessionUser,
  id: number,
  patch: {
    mailboxId?: number;
    title?: string;
    description?: string;
    fields?: SignatureField[];
    postSignAttachmentBase64?: string;
    postSignAttachmentName?: string;
    postSignAttachmentContentType?: string;
    removePostSignAttachment?: boolean;
    postSignDeliveryMode?: PostSignDeliveryMode;
    postSignBookingUrl?: string | null;
    postSignMessage?: string;
  },
): Promise<SignatureTemplate> {
  const existing = await first<TemplateRow>(env.DB, 'SELECT * FROM signature_templates WHERE id = ? AND user_id = ?', id, user.id);
  if (!existing) throw notFound('Template not found.');

  let mailboxId = existing.mailbox_id;
  if (patch.mailboxId !== undefined) {
    const mb = await resolveSendableMailbox(env.DB, user, patch.mailboxId);
    mailboxId = mb.id;
  }

  const title = patch.title !== undefined ? patch.title.trim().slice(0, 160) : existing.title;
  if (!title) throw badRequest('Template title is required.');

  const fieldsJson = patch.fields !== undefined ? JSON.stringify(sanitizeFields(patch.fields)) : existing.fields_json;
  const deliveryMode: PostSignDeliveryMode =
    patch.postSignDeliveryMode !== undefined
      ? patch.postSignDeliveryMode === 'merge_into_pdf'
        ? 'merge_into_pdf'
        : 'separate_attachment'
      : existing.post_sign_delivery_mode === 'merge_into_pdf'
        ? 'merge_into_pdf'
        : 'separate_attachment';

  let postKey = existing.post_sign_attachment_key;
  let postName = existing.post_sign_attachment_name;
  let postMime = existing.post_sign_attachment_content_type;

  if (patch.removePostSignAttachment && postKey) {
    await deletePdfFile(env, postKey).catch(() => undefined);
    postKey = null;
    postName = null;
    postMime = null;
  } else if (patch.postSignAttachmentBase64?.trim()) {
    const { bytes, detectedMime } = decodeBase64File(patch.postSignAttachmentBase64);
    if (bytes.byteLength === 0) throw badRequest('Post-signing attachment file is empty.');
    if (deliveryMode === 'merge_into_pdf' && !isPdfBytes(bytes)) {
      throw badRequest('To merge into the final PDF, the post-signing attachment must be a valid PDF file.');
    }
    if (postKey) await deletePdfFile(env, postKey).catch(() => undefined);
    postName = (patch.postSignAttachmentName?.trim() || 'Post_Signing_Packet.pdf').replace(/[/\\]+/g, '_').slice(0, 160);
    postMime = (patch.postSignAttachmentContentType?.trim() || detectedMime || (isPdfBytes(bytes) ? 'application/pdf' : 'application/octet-stream')).slice(0, 120);
    postKey = await putPdfFile(env, `esign/templates/${id}-post-sign`, bytes, postMime);
  } else if (deliveryMode === 'merge_into_pdf' && postKey) {
    // Validate existing attachment is actually a PDF before switching mode to merge_into_pdf
    const existingBytes = await getPdfFile(env, postKey);
    if (!existingBytes || !isPdfBytes(existingBytes)) {
      throw badRequest('Merge into PDF mode requires the attached file to be a PDF.');
    }
  }

  const bookingUrl =
    patch.postSignBookingUrl !== undefined ? patch.postSignBookingUrl?.trim().slice(0, 500) || null : existing.post_sign_booking_url;
  const postMsg =
    patch.postSignMessage !== undefined ? patch.postSignMessage.trim().slice(0, 2000) : existing.post_sign_message ?? '';

  await run(
    env.DB,
    `UPDATE signature_templates
        SET mailbox_id = ?, title = ?, description = ?, fields_json = ?,
            post_sign_attachment_key = ?, post_sign_attachment_name = ?, post_sign_attachment_content_type = ?,
            post_sign_delivery_mode = ?, post_sign_booking_url = ?, post_sign_message = ?
      WHERE id = ? AND user_id = ?`,
    mailboxId,
    title,
    patch.description !== undefined ? patch.description.trim().slice(0, 2000) : existing.description,
    fieldsJson,
    postKey,
    postName,
    postMime,
    deliveryMode,
    bookingUrl,
    postMsg,
    id,
    user.id,
  );

  const list = await listTemplates(env, user);
  const updated = list.find((t) => t.id === id);
  if (!updated) throw notFound('Template not found.');
  return updated;
}

export async function deleteTemplate(env: Env, user: SessionUser, id: number): Promise<void> {
  const existing = await first<TemplateRow>(env.DB, 'SELECT * FROM signature_templates WHERE id = ? AND user_id = ?', id, user.id);
  if (!existing) throw notFound('Template not found.');

  // Collect child requests so we can clean up any sealed PDFs from R2/D1 before deleting D1 rows.
  const childRequests = await all<{ id: number; signed_file_key: string | null }>(
    env.DB,
    'SELECT id, signed_file_key FROM signature_requests WHERE template_id = ? AND user_id = ?',
    id,
    user.id,
  );

  const stmts: D1PreparedStatement[] = [];
  for (const child of childRequests) {
    stmts.push(env.DB.prepare('DELETE FROM signature_request_signers WHERE request_id = ?').bind(child.id));
  }
  stmts.push(env.DB.prepare('DELETE FROM signature_requests WHERE template_id = ? AND user_id = ?').bind(id, user.id));
  stmts.push(env.DB.prepare('DELETE FROM signature_templates WHERE id = ? AND user_id = ?').bind(id, user.id));
  await env.DB.batch(stmts);

  // Detach any booking event types referencing this template so they don't keep a dangling ID.
  await run(
    env.DB,
    'UPDATE booking_event_types SET linked_signature_template_id = NULL WHERE user_id = ? AND linked_signature_template_id = ?',
    user.id,
    String(id),
  ).catch(() => undefined);

  const keysToDelete = new Set<string>([existing.file_key]);
  if (existing.post_sign_attachment_key) keysToDelete.add(existing.post_sign_attachment_key);
  for (const child of childRequests) {
    if (child.signed_file_key) keysToDelete.add(child.signed_file_key);
  }
  for (const key of keysToDelete) {
    await deletePdfFile(env, key).catch(() => undefined);
  }
}

export async function deleteRequest(env: Env, user: SessionUser, id: number): Promise<void> {
  const existing = await first<{ id: number; signed_file_key: string | null }>(
    env.DB,
    'SELECT id, signed_file_key FROM signature_requests WHERE id = ? AND user_id = ?',
    id,
    user.id,
  );
  if (!existing) throw notFound('Document not found.');

  // Delete signer rows and the request record so all public signing tokens immediately become invalid.
  await env.DB.batch([
    env.DB.prepare('DELETE FROM signature_request_signers WHERE request_id = ?').bind(existing.id),
    env.DB.prepare('DELETE FROM signature_requests WHERE id = ? AND user_id = ?').bind(existing.id, user.id),
  ]);

  // Only remove the request's own sealed PDF — never the shared parent template PDF.
  if (existing.signed_file_key) {
    await deletePdfFile(env, existing.signed_file_key).catch(() => undefined);
  }
}

export async function getTemplatePdf(env: Env, user: SessionUser, id: number): Promise<{ bytes: Uint8Array; filename: string }> {
  const row = await first<TemplateRow>(env.DB, 'SELECT * FROM signature_templates WHERE id = ? AND user_id = ?', id, user.id);
  if (!row) throw notFound('Template not found.');
  const bytes = await getPdfFile(env, row.file_key);
  if (!bytes) throw notFound('Template PDF file could not be loaded.');
  const safeName = row.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `template-${row.id}`;
  return { bytes, filename: `${safeName}.pdf` };
}

// ── Signature Requests CRUD (Single-Party & Dual-Company Multi-Party) ────────────────────────

interface JoinedRequestRow extends RequestRow {
  template_title: string;
  template_description: string;
  template_file_key: string;
  template_fields_json: string;
  post_sign_attachment_key: string | null;
  post_sign_attachment_name: string | null;
  post_sign_attachment_content_type: string | null;
  post_sign_delivery_mode: PostSignDeliveryMode | null;
  post_sign_booking_url: string | null;
  post_sign_message: string | null;
  mailbox_address: string;
  sender_name: string;
}

const JOINED_REQUEST_SQL = `
  SELECT r.*, t.title AS template_title, t.description AS template_description,
         t.file_key AS template_file_key, t.fields_json AS template_fields_json,
         t.post_sign_attachment_key, t.post_sign_attachment_name, t.post_sign_attachment_content_type,
         t.post_sign_delivery_mode, t.post_sign_booking_url, t.post_sign_message,
         m.address AS mailbox_address, COALESCE(NULLIF(m.display_name, ''), u.name, u.email) AS sender_name
    FROM signature_requests r
    JOIN signature_templates t ON t.id = r.template_id
    JOIN mailboxes m ON m.id = r.mailbox_id
    JOIN users u ON u.id = r.user_id`;

function mapSignerRow(s: SignerRow, appUrl: string | null, includeTokens: boolean): SignatureRequestSigner {
  return {
    id: s.id,
    role: s.role,
    signingOrder: s.signing_order,
    signerName: s.signer_name,
    signerEmail: s.signer_email,
    ...(includeTokens
      ? {
          signingToken: s.signing_token,
          signingPath: publicSignPath(s.signing_token),
          signingUrl: publicSignUrl(appUrl, s.signing_token),
        }
      : {}),
    status: s.status,
    viewedAt: s.viewed_at,
    signedAt: s.signed_at,
  };
}

function synthesizeLegacySigner(r: JoinedRequestRow): SignerRow {
  return {
    id: r.id,
    request_id: r.id,
    role: 'recipient',
    signing_order: 1,
    signer_name: r.signer_name,
    signer_email: r.signer_email,
    signing_token: r.signing_token,
    status: r.status === 'completed' ? 'signed' : r.status,
    submissions_json: '[]',
    signer_ip: null,
    signer_user_agent: null,
    viewed_at: r.viewed_at,
    signed_at: r.completed_at,
    created_at: r.created_at,
  };
}

function toRequestSummary(r: JoinedRequestRow, signerRows: SignerRow[], appUrl: string | null): SignatureRequest {
  const effectiveSigners = signerRows.length ? signerRows : [synthesizeLegacySigner(r)];
  const signers = effectiveSigners.map((s) => mapSignerRow(s, appUrl, true));
  const awaitingCountersign =
    r.status !== 'completed' &&
    r.status !== 'declined' &&
    signers.length > 1 &&
    signers.some((s) => s.status === 'signed') &&
    signers.some((s) => s.status !== 'signed');

  return {
    id: r.id,
    templateId: r.template_id,
    templateTitle: r.template_title,
    userId: r.user_id,
    mailboxId: r.mailbox_id,
    senderName: r.sender_name,
    senderEmail: r.mailbox_address,
    signerName: r.signer_name,
    signerEmail: r.signer_email,
    signingToken: r.signing_token,
    signingPath: publicSignPath(r.signing_token),
    signingUrl: publicSignUrl(appUrl, r.signing_token),
    status: r.status,
    awaitingCountersign,
    signers,
    signedFileKey: r.signed_file_key,
    documentHashSha256: r.document_hash_sha256,
    auditLog: parseJson<AuditLogEntry[]>(r.audit_log_json, []),
    viewedAt: r.viewed_at,
    completedAt: r.completed_at,
    createdAt: r.created_at,
    originalPdfUrl: `/api/esign/requests/${r.id}/pdf?variant=original`,
    signedPdfUrl: r.signed_file_key ? `/api/esign/requests/${r.id}/pdf?variant=signed` : null,
    hasPostSignAttachment: Boolean(r.post_sign_attachment_key),
    postSignAttachmentName: r.post_sign_attachment_name ?? null,
    postSignDeliveryMode: r.post_sign_delivery_mode === 'merge_into_pdf' ? 'merge_into_pdf' : 'separate_attachment',
    postSignBookingUrl: resolveFullUrl(appUrl, r.post_sign_booking_url),
    bccEmails: parseBccEmails(r.bcc_emails),
  };
}

export async function listRequests(env: Env, user: SessionUser, limit = 100): Promise<SignatureRequest[]> {
  const settings = await loadSettings(env.DB);
  const rows = await all<JoinedRequestRow>(
    env.DB,
    `${JOINED_REQUEST_SQL} WHERE r.user_id = ? ORDER BY r.created_at DESC LIMIT ?`,
    user.id,
    Math.min(Math.max(limit, 1), 200),
  );
  if (!rows.length) return [];

  const ids = rows.map((r) => r.id);
  const qs = ids.map(() => '?').join(',');
  const signerRows = await all<SignerRow>(
    env.DB,
    `SELECT * FROM signature_request_signers WHERE request_id IN (${qs}) ORDER BY signing_order ASC`,
    ...ids,
  );
  const byReq = new Map<number, SignerRow[]>();
  for (const s of signerRows) {
    const list = byReq.get(s.request_id) ?? [];
    list.push(s);
    byReq.set(s.request_id, list);
  }
  const baseUrlMap = await resolvePublicBaseUrlsForMailboxes(
    env.DB,
    rows.map((r) => r.mailbox_id),
    settings.appUrl,
  );
  return rows.map((r) => toRequestSummary(r, byReq.get(r.id) ?? [], baseUrlMap.get(r.mailbox_id) ?? settings.appUrl));
}

export async function getRequest(env: Env, user: SessionUser, id: number): Promise<SignatureRequest> {
  const settings = await loadSettings(env.DB);
  const row = await first<JoinedRequestRow>(env.DB, `${JOINED_REQUEST_SQL} WHERE r.id = ? AND r.user_id = ?`, id, user.id);
  if (!row) throw notFound('Signature request not found.');
  const signers = await all<SignerRow>(
    env.DB,
    'SELECT * FROM signature_request_signers WHERE request_id = ? ORDER BY signing_order ASC',
    row.id,
  );
  const baseUrl = await resolvePublicBaseUrlForMailbox(env.DB, row.mailbox_id, settings.appUrl);
  return toRequestSummary(row, signers, baseUrl);
}

async function emailSigningInvitation(
  env: Env,
  params: {
    mailboxId: number;
    senderName: string;
    senderEmail: string;
    signerName: string;
    signerEmail: string;
    title: string;
    signUrl: string;
    note?: string;
    isCountersign?: boolean;
    priorSignerName?: string;
    originUrl?: string;
  },
): Promise<{ sent: boolean; error?: string }> {
  const settings = await loadSettings(env.DB);
  const brand = await resolveDomainBrandForMailbox(env.DB, params.mailboxId, {
    appUrl: settings.appUrl,
    originUrl: params.originUrl,
    fallbackInstanceName: settings.instanceName,
  });
  const brandHeaderHtml = renderBrandedEmailHeaderHtml(brand);

  const subject = params.isCountersign
    ? `Countersignature requested: ${params.title}`
    : `Signature requested: ${params.title}`;
  const intro = params.isCountersign
    ? `${params.priorSignerName || 'The external recipient'} has signed "${params.title}". It is now your turn to countersign and seal the agreement.`
    : `${params.senderName} has sent you "${params.title}" to review and sign electronically.`;

  const text = [
    `Hi ${params.signerName},`,
    '',
    intro,
    params.note ? `\n${params.note}` : '',
    '',
    `Review & sign here: ${params.signUrl}`,
  ]
    .filter((l, i, arr) => l !== '' || arr[i - 1] !== '')
    .join('\n');

  const html = `<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.55;color:#111">
    ${brandHeaderHtml}
    <p>Hi ${escapeHtml(params.signerName)},</p>
    <p>${escapeHtml(intro)}</p>
    ${params.note ? `<blockquote style="border-left:3px solid #d1d5db;margin:12px 0;padding:4px 12px;color:#374151">${escapeHtml(params.note)}</blockquote>` : ''}
    <p><a href="${escapeHtml(params.signUrl)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">${params.isCountersign ? 'Countersign & Seal Document' : 'Review & Sign Document'}</a></p>
    <p style="font-size:12px;color:#555">Or open: ${escapeHtml(params.signUrl)}</p>
  </div>`;

  const res = await sendTransactionalEmail(env, {
    mailboxId: params.mailboxId,
    from: { name: params.senderName, address: params.senderEmail },
    to: [{ name: params.signerName, address: params.signerEmail }],
    subject,
    text,
    html,
  });
  return { sent: res.sent, error: res.error };
}

export async function createRequest(
  env: Env,
  user: SessionUser,
  input: {
    templateId: number;
    mailboxId?: number | null;
    signerName: string;
    signerEmail: string;
    countersignerName?: string | null;
    countersignerEmail?: string | null;
    signingOrder?: 'recipient_first' | 'sender_first';
    sendEmail?: boolean;
    message?: string;
    bccEmails?: string | null;
    ipAddress?: string;
    userAgent?: string;
    originUrl?: string;
  },
): Promise<{ request: SignatureRequest; emailSent: boolean; emailError?: string }> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const tpl = await first<TemplateRow>(db, 'SELECT * FROM signature_templates WHERE id = ? AND user_id = ?', input.templateId, user.id);
  if (!tpl) throw notFound('Signature template not found.');

  const mailbox = await resolveSendableMailbox(db, user, input.mailboxId ?? tpl.mailbox_id);
  const signerName = input.signerName.trim().slice(0, 120);
  const signerEmail = normalizeAddress(input.signerEmail);
  if (!signerName) throw badRequest('Signer name is required.');
  if (!isValidAddress(signerEmail)) throw badRequest('Please enter a valid signer email address.');

  const csEmailRaw = (input.countersignerEmail ?? '').trim();
  const csNameRaw = (input.countersignerName ?? '').trim().slice(0, 120);
  const hasCountersigner = Boolean(csEmailRaw);
  const countersignerEmail = hasCountersigner ? normalizeAddress(csEmailRaw) : '';
  const countersignerName = hasCountersigner ? csNameRaw || mailbox.displayName : '';
  if (hasCountersigner && !isValidAddress(countersignerEmail)) {
    throw badRequest('Please enter a valid countersigner email address.');
  }

  const rawBcc = input.bccEmails !== undefined ? input.bccEmails : mailbox.defaultDocumentBcc;
  const bccValidated = parseBccEmailsStrict(rawBcc);
  const bccCsv = bccValidated.length ? bccValidated.join(', ') : null;

  const id = newId();
  const recipientToken = randomToken(32);
  const senderToken = hasCountersigner ? randomToken(32) : '';
  const now = Date.now();
  const senderFirst = hasCountersigner && input.signingOrder === 'sender_first';

  const auditLog: AuditLogEntry[] = [
    {
      event: 'created',
      timestampUtc: new Date(now).toISOString(),
      actorName: mailbox.displayName,
      actorEmail: mailbox.address,
      ipAddress: input.ipAddress ?? '',
      userAgent: (input.userAgent ?? '').slice(0, 300),
      note:
        (hasCountersigner ? `Two-party signing (${senderFirst ? 'sender first' : 'recipient first'})` : 'Single-party signing') +
        (bccValidated.length ? ` · BCC: ${bccValidated.join(', ')}` : ''),
    },
  ];

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO signature_requests
          (id, template_id, user_id, mailbox_id, signer_name, signer_email, signing_token, status, audit_log_json, bcc_emails, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .bind(id, tpl.id, user.id, mailbox.id, signerName, signerEmail, recipientToken, JSON.stringify(auditLog), bccCsv, now),
    db
      .prepare(
        `INSERT INTO signature_request_signers
          (id, request_id, role, signing_order, signer_name, signer_email, signing_token, status, submissions_json, created_at)
         VALUES (?, ?, 'recipient', ?, ?, ?, ?, ?, '[]', ?)`,
      )
      .bind(newId(), id, senderFirst ? 2 : 1, signerName, signerEmail, recipientToken, senderFirst ? 'waiting' : 'pending', now),
  ];

  if (hasCountersigner) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO signature_request_signers
            (id, request_id, role, signing_order, signer_name, signer_email, signing_token, status, submissions_json, created_at)
           VALUES (?, ?, 'sender', ?, ?, ?, ?, ?, '[]', ?)`,
        )
        .bind(newId(), id, senderFirst ? 1 : 2, countersignerName, countersignerEmail, senderToken, senderFirst ? 'pending' : 'waiting', now),
    );
  }

  await db.batch(stmts);

  let emailSent = false;
  let emailError: string | undefined;
  if (input.sendEmail) {
    const firstSigner = senderFirst
      ? { name: countersignerName, email: countersignerEmail, token: senderToken }
      : { name: signerName, email: signerEmail, token: recipientToken };

    const baseUrl = await resolvePublicBaseUrlForMailbox(db, mailbox.id, settings.appUrl, input.originUrl);
    const sendRes = await emailSigningInvitation(env, {
      mailboxId: mailbox.id,
      senderName: mailbox.displayName,
      senderEmail: mailbox.address,
      signerName: firstSigner.name,
      signerEmail: firstSigner.email,
      title: tpl.title,
      signUrl: publicSignUrl(baseUrl, firstSigner.token),
      note: input.message?.trim() || undefined,
      originUrl: input.originUrl,
    });
    emailSent = sendRes.sent;
    emailError = sendRes.error;
    if (emailSent) {
      auditLog.push({
        event: 'sent',
        timestampUtc: new Date().toISOString(),
        actorName: mailbox.displayName,
        actorEmail: mailbox.address,
        ipAddress: input.ipAddress ?? '',
        userAgent: (input.userAgent ?? '').slice(0, 300),
        note: `Emailed signing link to ${firstSigner.email}`,
      });
    } else {
      auditLog.push({
        event: 'email_failed',
        timestampUtc: new Date().toISOString(),
        actorName: mailbox.displayName,
        actorEmail: mailbox.address,
        ipAddress: input.ipAddress ?? '',
        userAgent: (input.userAgent ?? '').slice(0, 300),
        note: `Email to ${firstSigner.email} failed: ${emailError || 'Sending provider rejected or skipped delivery.'}`,
      });
    }
    await run(db, 'UPDATE signature_requests SET audit_log_json = ? WHERE id = ?', JSON.stringify(auditLog), id);
  }

  return { request: await getRequest(env, user, id), emailSent, ...(emailError ? { emailError } : {}) };
}

export async function resendRequestEmail(
  env: Env,
  user: SessionUser,
  id: number,
  meta: { ipAddress?: string; userAgent?: string; originUrl?: string } = {},
): Promise<{ request: SignatureRequest; emailSent: boolean; emailError?: string; recipientEmail: string }> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const row = await first<JoinedRequestRow>(db, `${JOINED_REQUEST_SQL} WHERE r.id = ? AND r.user_id = ?`, id, user.id);
  if (!row) throw notFound('Signature request not found.');
  if (row.status === 'completed' || row.status === 'declined') {
    throw badRequest(`Cannot resend email for a ${row.status} request.`);
  }

  const signers = await all<SignerRow>(
    db,
    'SELECT * FROM signature_request_signers WHERE request_id = ? ORDER BY signing_order ASC',
    row.id,
  );
  const effectiveSigners = signers.length ? signers : [synthesizeLegacySigner(row)];
  const activeSigner = effectiveSigners.find((s) => s.status === 'pending' || s.status === 'viewed') ?? effectiveSigners[0];
  if (!activeSigner || activeSigner.status === 'signed' || activeSigner.status === 'declined') {
    throw badRequest('There is no pending signer to email for this request.');
  }

  const priorSigned = effectiveSigners.find((s) => s.status === 'signed');
  const baseUrl = await resolvePublicBaseUrlForMailbox(db, row.mailbox_id, settings.appUrl, meta.originUrl);
  const sendRes = await emailSigningInvitation(env, {
    mailboxId: row.mailbox_id,
    senderName: row.sender_name,
    senderEmail: row.mailbox_address,
    signerName: activeSigner.signer_name,
    signerEmail: activeSigner.signer_email,
    title: row.template_title,
    signUrl: publicSignUrl(baseUrl, activeSigner.signing_token),
    isCountersign: activeSigner.signing_order > 1,
    priorSignerName: priorSigned?.signer_name,
    originUrl: meta.originUrl,
  });

  const auditLog = parseJson<AuditLogEntry[]>(row.audit_log_json, []);
  if (sendRes.sent) {
    auditLog.push({
      event: 'sent',
      timestampUtc: new Date().toISOString(),
      actorName: row.sender_name,
      actorEmail: row.mailbox_address,
      actorRole: activeSigner.role,
      ipAddress: meta.ipAddress ?? '',
      userAgent: (meta.userAgent ?? '').slice(0, 300),
      note: `Resent signing link to ${activeSigner.signer_email}`,
    });
  } else {
    auditLog.push({
      event: 'email_failed',
      timestampUtc: new Date().toISOString(),
      actorName: row.sender_name,
      actorEmail: row.mailbox_address,
      actorRole: activeSigner.role,
      ipAddress: meta.ipAddress ?? '',
      userAgent: (meta.userAgent ?? '').slice(0, 300),
      note: `Resend to ${activeSigner.signer_email} failed: ${sendRes.error || 'Sending provider rejected or skipped delivery.'}`,
    });
  }
  await run(db, 'UPDATE signature_requests SET audit_log_json = ? WHERE id = ?', JSON.stringify(auditLog), row.id);

  return {
    request: await getRequest(env, user, row.id),
    emailSent: sendRes.sent,
    ...(sendRes.error ? { emailError: sendRes.error } : {}),
    recipientEmail: activeSigner.signer_email,
  };
}

// Auto-generates a personalized single-recipient E-Signature request when a guest books a
// Booking Event Type that has `linked_signature_template_id` set. Strictly verifies the template
// belongs to the event host's `userId` and returns null gracefully if the template was removed.
export async function createBookingLinkedSignatureRequest(
  env: Env,
  params: {
    userId: number;
    mailboxId: number;
    senderName: string;
    senderEmail: string;
    templateId: number;
    signerName: string;
    signerEmail: string;
    bookingTitle: string;
    bookingId: number;
  },
): Promise<{
  id: number;
  templateTitle: string;
  signingToken: string;
  signingPath: string;
  signingUrl: string;
} | null> {
  const db = env.DB;
  const tpl = await first<TemplateRow>(db, 'SELECT * FROM signature_templates WHERE id = ? AND user_id = ?', params.templateId, params.userId);
  if (!tpl) return null;

  const settings = await loadSettings(db);
  const id = newId();
  const recipientToken = randomToken(32);
  const now = Date.now();
  const signerName = params.signerName.trim().slice(0, 120) || params.signerEmail;
  const signerEmail = normalizeAddress(params.signerEmail);

  const auditLog: AuditLogEntry[] = [
    {
      event: 'created',
      timestampUtc: new Date(now).toISOString(),
      actorName: params.senderName,
      actorEmail: params.senderEmail,
      ipAddress: '',
      userAgent: 'OpenInbox Booking Automation',
      note: `Auto-generated for booking "${params.bookingTitle}" (#${params.bookingId})`,
    },
  ];

  const mbRow = await first<{ default_document_bcc: string | null }>(
    db,
    'SELECT default_document_bcc FROM mailboxes WHERE id = ?',
    params.mailboxId,
  ).catch(() => null);
  const bccCsv = parseBccEmails(mbRow?.default_document_bcc).join(', ') || null;

  await db.batch([
    db
      .prepare(
        `INSERT INTO signature_requests
          (id, template_id, user_id, mailbox_id, signer_name, signer_email, signing_token, status, audit_log_json, bcc_emails, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .bind(id, tpl.id, params.userId, params.mailboxId, signerName, signerEmail, recipientToken, JSON.stringify(auditLog), bccCsv, now),
    db
      .prepare(
        `INSERT INTO signature_request_signers
          (id, request_id, role, signing_order, signer_name, signer_email, signing_token, status, submissions_json, created_at)
         VALUES (?, ?, 'recipient', 1, ?, ?, ?, 'pending', '[]', ?)`,
      )
      .bind(newId(), id, signerName, signerEmail, recipientToken, now),
  ]);

  const baseUrl = await resolvePublicBaseUrlForMailbox(db, params.mailboxId, settings.appUrl);
  return {
    id,
    templateTitle: tpl.title,
    signingToken: recipientToken,
    signingPath: publicSignPath(recipientToken),
    signingUrl: publicSignUrl(baseUrl, recipientToken),
  };
}

export async function getRequestPdf(
  env: Env,
  user: SessionUser,
  id: number,
  variant: 'original' | 'signed',
): Promise<{ bytes: Uint8Array; filename: string }> {
  const row = await first<JoinedRequestRow>(env.DB, `${JOINED_REQUEST_SQL} WHERE r.id = ? AND r.user_id = ?`, id, user.id);
  if (!row) throw notFound('Signature request not found.');
  const useSigned = variant === 'signed' && Boolean(row.signed_file_key);
  const key = useSigned ? row.signed_file_key! : row.template_file_key;
  const bytes = await getPdfFile(env, key);
  if (!bytes) throw notFound('PDF file could not be loaded.');
  const base = row.template_title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `doc-${row.id}`;
  return { bytes, filename: useSigned ? `${base}-signed-sealed.pdf` : `${base}.pdf` };
}

// ── Public Signing Portal (/api/public/sign/:signing_token) ──────────────────────────────────

async function resolvePublicToken(
  db: D1Database,
  signingToken: string,
): Promise<{ req: JoinedRequestRow; signers: SignerRow[]; current: SignerRow; isLegacy: boolean }> {
  const signerHit = await first<SignerRow>(db, 'SELECT * FROM signature_request_signers WHERE signing_token = ?', signingToken);
  if (signerHit) {
    const req = await first<JoinedRequestRow>(db, `${JOINED_REQUEST_SQL} WHERE r.id = ?`, signerHit.request_id);
    if (!req) throw notFound('This document is no longer available.');
    const signers = await all<SignerRow>(
      db,
      'SELECT * FROM signature_request_signers WHERE request_id = ? ORDER BY signing_order ASC',
      req.id,
    );
    const current = signers.find((s) => s.id === signerHit.id) ?? signerHit;
    return { req, signers, current, isLegacy: false };
  }

  // Legacy fallback for requests created before migration 0014
  const req = await first<JoinedRequestRow>(db, `${JOINED_REQUEST_SQL} WHERE r.signing_token = ?`, signingToken);
  if (!req) throw notFound('This document is no longer available.');
  const legacy = synthesizeLegacySigner(req);
  return { req, signers: [legacy], current: legacy, isLegacy: true };
}

export async function getPublicSigningRequest(
  env: Env,
  signingToken: string,
  meta: { ipAddress: string; userAgent: string },
): Promise<PublicSigningRequest> {
  const settings = await loadSettings(env.DB);
  const { req, signers, current, isLegacy } = await resolvePublicToken(env.DB, signingToken);

  let reqStatus = req.status;
  let reqViewedAt = req.viewed_at;
  let currentStatus = current.status;
  const auditLog = parseJson<AuditLogEntry[]>(req.audit_log_json, []);

  // Record first view timestamp, IP, and User-Agent when this signer is active ('pending').
  if (currentStatus === 'pending' && reqStatus !== 'completed' && reqStatus !== 'declined') {
    const now = Date.now();
    currentStatus = 'viewed';
    if (reqStatus === 'pending') reqStatus = 'viewed';
    if (!reqViewedAt) reqViewedAt = now;
    auditLog.push({
      event: 'viewed',
      timestampUtc: new Date(now).toISOString(),
      actorName: current.signer_name,
      actorEmail: current.signer_email,
      actorRole: current.role,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent.slice(0, 300),
    });

    const stmts: D1PreparedStatement[] = [
      env.DB
        .prepare("UPDATE signature_requests SET status = CASE WHEN status = 'pending' THEN 'viewed' ELSE status END, viewed_at = COALESCE(viewed_at, ?), audit_log_json = ? WHERE id = ?")
        .bind(now, JSON.stringify(auditLog), req.id),
    ];
    if (!isLegacy) {
      stmts.push(
        env.DB
          .prepare("UPDATE signature_request_signers SET status = 'viewed', viewed_at = COALESCE(viewed_at, ?), signer_ip = ?, signer_user_agent = ? WHERE id = ? AND status = 'pending'")
          .bind(now, meta.ipAddress, meta.userAgent.slice(0, 300), current.id),
      );
    }
    await env.DB.batch(stmts);
    await logActivity(env.DB, {
      userId: req.user_id,
      mailboxId: req.mailbox_id,
      eventType: 'document.viewed',
      title: `Document Viewed by ${current.signer_name}`,
      description: `${req.template_title} · Opened via public signing portal`,
      actionUrl: '/esign',
    });
  }

  const allFields = parseJson<SignatureField[]>(req.template_fields_json, []);
  const myFields = allFields.filter((f) => (f.role ?? 'recipient') === current.role);
  const priorSubmissions: FieldSubmissionValue[] = [];
  for (const s of signers) {
    if (s.status === 'signed') {
      priorSubmissions.push(...parseJson<FieldSubmissionValue[]>(s.submissions_json, []));
    }
  }
  const priorIds = new Set(priorSubmissions.map((p) => p.fieldId));
  const priorFields = allFields.filter((f) => (f.role ?? 'recipient') !== current.role && priorIds.has(f.id));

  const mappedSigners = signers.map((s) => ({
    role: s.role,
    signingOrder: s.signing_order,
    signerName: s.signer_name,
    signerEmail: s.signer_email,
    status: s.id === current.id ? currentStatus : s.status,
    signedAt: s.signed_at,
  }));

  const awaitingCountersign =
    reqStatus !== 'completed' &&
    reqStatus !== 'declined' &&
    mappedSigners.length > 1 &&
    mappedSigners.some((s) => s.status === 'signed') &&
    mappedSigners.some((s) => s.status !== 'signed');

  const brand = await resolveDomainBrandForMailbox(env.DB, req.mailbox_id, {
    appUrl: settings.appUrl,
    fallbackInstanceName: settings.instanceName,
  });

  return {
    id: req.id,
    templateTitle: req.template_title,
    templateDescription: req.template_description,
    senderName: req.sender_name,
    senderEmail: req.mailbox_address,
    signerName: current.signer_name,
    signerEmail: current.signer_email,
    currentSigner: {
      role: current.role,
      signingOrder: current.signing_order,
      signerName: current.signer_name,
      signerEmail: current.signer_email,
      status: currentStatus,
    },
    signers: mappedSigners,
    status: reqStatus,
    awaitingCountersign,
    fields: myFields,
    priorFields,
    priorSubmissions,
    documentHashSha256: req.document_hash_sha256,
    auditLog,
    viewedAt: reqViewedAt,
    completedAt: req.completed_at,
    createdAt: req.created_at,
    pdfUrl: `/api/public/sign/${encodeURIComponent(signingToken)}/pdf`,
    instanceName: settings.instanceName,
    brandName: brand.companyName,
    brandLogoUrl: brand.logoPath,
    postSignBookingUrl: resolveFullUrl(brand.publicBaseUrl ?? settings.appUrl, req.post_sign_booking_url),
    postSignMessage: req.post_sign_message ?? '',
    postSignAttachmentName: req.post_sign_attachment_name ?? null,
    postSignDeliveryMode: req.post_sign_delivery_mode === 'merge_into_pdf' ? 'merge_into_pdf' : 'separate_attachment',
  };
}

export async function getPublicSigningPdf(env: Env, signingToken: string): Promise<{ bytes: Uint8Array; filename: string }> {
  const { req } = await resolvePublicToken(env.DB, signingToken);
  const useSigned = req.status === 'completed' && Boolean(req.signed_file_key);
  const key = useSigned ? req.signed_file_key! : req.template_file_key;
  const bytes = await getPdfFile(env, key);
  if (!bytes) throw notFound('Document PDF could not be loaded.');
  const base = req.template_title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `doc-${req.id}`;
  return { bytes, filename: useSigned ? `${base}-signed-sealed.pdf` : `${base}.pdf` };
}

export async function completePublicSigning(
  env: Env,
  signingToken: string,
  input: {
    signerName?: string;
    submissions: FieldSubmissionValue[];
    consentAccepted: boolean;
    ipAddress: string;
    userAgent: string;
    originUrl?: string;
  },
): Promise<{
  id: number;
  status: 'completed' | 'awaiting_countersign';
  completedAt: number | null;
  documentHashSha256: string | null;
  downloadUrl: string;
  emailSent: boolean;
  nextSignerName?: string;
  nextSignerEmail?: string;
  auditLog: AuditLogEntry[];
}> {
  if (!input.consentAccepted) throw badRequest('You must agree to the electronic signature disclosure before signing.');
  const settings = await loadSettings(env.DB);
  const { req, signers, current, isLegacy } = await resolvePublicToken(env.DB, signingToken);

  if (req.status === 'completed') throw conflict('This document has already been completed.');
  if (req.status === 'declined') throw conflict('This signature request was declined.');
  if (current.status === 'signed') throw conflict('You have already signed this document.');
  if (current.status === 'waiting') throw conflict('This document is waiting for the previous party to sign first.');

  const allFields = parseJson<SignatureField[]>(req.template_fields_json, []);
  const myFields = allFields.filter((f) => (f.role ?? 'recipient') === current.role);
  const subMap = new Map(input.submissions.map((s) => [s.fieldId, s]));
  for (const f of myFields) {
    if (f.required) {
      const sub = subMap.get(f.id);
      if (!sub || !sub.value.trim()) {
        throw badRequest(`Please complete the required "${f.label}" field.`);
      }
    }
  }
  if (myFields.length === 0 && input.submissions.length === 0) {
    throw badRequest('Please provide your signature before submitting.');
  }

  const signerName = (input.signerName?.trim() || current.signer_name).slice(0, 120);
  const now = Date.now();
  const auditLog = parseJson<AuditLogEntry[]>(req.audit_log_json, []);
  auditLog.push({
    event: 'signed',
    timestampUtc: new Date(now).toISOString(),
    actorName: signerName,
    actorEmail: current.signer_email,
    actorRole: current.role,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent.slice(0, 300),
  });

  // Persist this party's signed state and submissions
  if (!isLegacy) {
    await run(
      env.DB,
      `UPDATE signature_request_signers
          SET status = 'signed', signer_name = ?, submissions_json = ?, signer_ip = ?, signer_user_agent = ?, signed_at = ?
        WHERE id = ?`,
      signerName,
      JSON.stringify(input.submissions),
      input.ipAddress,
      input.userAgent.slice(0, 300),
      now,
      current.id,
    );
  }

  // Check if another signer is next in signing order!
  const remainingSigners = signers.filter((s) => s.id !== current.id && s.status !== 'signed');
  if (remainingSigners.length > 0) {
    const nextSigner = remainingSigners[0];
    await run(
      env.DB,
      "UPDATE signature_request_signers SET status = 'pending' WHERE id = ? AND status = 'waiting'",
      nextSigner.id,
    );
    const nextBaseUrl = await resolvePublicBaseUrlForMailbox(env.DB, req.mailbox_id, settings.appUrl, input.originUrl);
    const nextUrl = publicSignUrl(nextBaseUrl, nextSigner.signing_token);
    const emailedNext = await emailSigningInvitation(env, {
      mailboxId: req.mailbox_id,
      senderName: req.sender_name,
      senderEmail: req.mailbox_address,
      signerName: nextSigner.signer_name,
      signerEmail: nextSigner.signer_email,
      title: req.template_title,
      signUrl: nextUrl,
      isCountersign: true,
      priorSignerName: signerName,
      originUrl: input.originUrl,
    });
    auditLog.push({
      event: 'countersign_requested',
      timestampUtc: new Date().toISOString(),
      actorName: req.sender_name,
      actorEmail: req.mailbox_address,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent.slice(0, 300),
      note: `Awaiting countersignature from ${nextSigner.signer_name} <${nextSigner.signer_email}>`,
    });
    if (emailedNext.sent) {
      auditLog.push({
        event: 'sent',
        timestampUtc: new Date().toISOString(),
        actorName: req.sender_name,
        actorEmail: req.mailbox_address,
        actorRole: nextSigner.role,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent.slice(0, 300),
        note: `Emailed countersignature link to ${nextSigner.signer_email}`,
      });
    } else {
      auditLog.push({
        event: 'email_failed',
        timestampUtc: new Date().toISOString(),
        actorName: req.sender_name,
        actorEmail: req.mailbox_address,
        actorRole: nextSigner.role,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent.slice(0, 300),
        note: `Countersign email to ${nextSigner.signer_email} failed: ${emailedNext.error || 'Sending provider rejected or skipped delivery.'}`,
      });
    }
    await run(
      env.DB,
      "UPDATE signature_requests SET status = 'viewed', audit_log_json = ? WHERE id = ?",
      JSON.stringify(auditLog),
      req.id,
    );

    await logActivity(env.DB, {
      userId: req.user_id,
      mailboxId: req.mailbox_id,
      eventType: 'document.signed',
      title: `${req.template_title} Signed by ${signerName}`,
      description: `Awaiting countersignature from ${nextSigner.signer_name} (${nextSigner.signer_email})`,
      actionUrl: '/esign',
    });

    return {
      id: req.id,
      status: 'awaiting_countersign',
      completedAt: null,
      documentHashSha256: null,
      downloadUrl: `/api/public/sign/${encodeURIComponent(signingToken)}/pdf?download=1`,
      emailSent: emailedNext.sent,
      nextSignerName: nextSigner.signer_name,
      nextSignerEmail: nextSigner.signer_email,
      auditLog,
    };
  }

  // ALL required parties have signed -> Finalize, merge optional post-sign PDF, seal SHA-256 Certificate, and deliver!
  const originalBytes = await getPdfFile(env, req.template_file_key);
  if (!originalBytes) throw notFound('Original PDF document could not be loaded.');
  const brand = await resolveDomainBrandForMailbox(env.DB, req.mailbox_id, {
    appUrl: settings.appUrl,
    originUrl: input.originUrl,
    fallbackInstanceName: settings.instanceName,
  });

  const allSubmissions: FieldSubmissionValue[] = [];
  const signerSummaries: SealSignerSummary[] = [];
  for (const s of signers) {
    if (s.id === current.id) {
      allSubmissions.push(...input.submissions);
      signerSummaries.push({
        role: s.role,
        signerName,
        signerEmail: s.signer_email,
        signerIp: input.ipAddress,
        signerUserAgent: input.userAgent,
        viewedAt: s.viewed_at ?? req.viewed_at,
        signedAt: now,
      });
    } else {
      allSubmissions.push(...parseJson<FieldSubmissionValue[]>(s.submissions_json, []));
      signerSummaries.push({
        role: s.role,
        signerName: s.signer_name,
        signerEmail: s.signer_email,
        signerIp: s.signer_ip ?? 'unknown',
        signerUserAgent: s.signer_user_agent ?? 'unknown',
        viewedAt: s.viewed_at,
        signedAt: s.signed_at,
      });
    }
  }

  // Load optional template Post-Signing Custom Attachment
  const deliveryMode: PostSignDeliveryMode = req.post_sign_delivery_mode === 'merge_into_pdf' ? 'merge_into_pdf' : 'separate_attachment';
  let postAttachmentBytes: Uint8Array | null = null;
  if (req.post_sign_attachment_key) {
    postAttachmentBytes = await getPdfFile(env, req.post_sign_attachment_key);
  }
  const mergePdfBytes = deliveryMode === 'merge_into_pdf' && postAttachmentBytes && isPdfBytes(postAttachmentBytes) ? postAttachmentBytes : null;

  const completedAt = Date.now();
  auditLog.push({
    event: 'completed',
    timestampUtc: new Date(completedAt).toISOString(),
    actorName: brand.hasCustomBrand ? `${brand.companyName} E-Sign` : `${settings.instanceName} Contracts & E-Sign`,
    actorEmail: req.mailbox_address,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent.slice(0, 300),
    note: mergePdfBytes
      ? `Sealed with merged packet: ${req.post_sign_attachment_name}`
      : postAttachmentBytes
        ? `Sealed with separate packet: ${req.post_sign_attachment_name}`
        : undefined,
  });

  const documentId = `DOC-${req.id}`;
  const { sealedBytes, documentHashSha256 } = await sealPdfWithFieldsAndCertificate(originalBytes, {
    documentId,
    title: req.template_title,
    senderName: req.sender_name,
    senderEmail: req.mailbox_address,
    signers: signerSummaries,
    fields: allFields,
    submissions: allSubmissions,
    createdAt: req.created_at,
    completedAt,
    auditLog,
    mergeAttachmentPdfBytes: mergePdfBytes,
    mergeAttachmentName: mergePdfBytes ? req.post_sign_attachment_name : null,
    separateAttachmentName: !mergePdfBytes && postAttachmentBytes ? req.post_sign_attachment_name : null,
    brandName: brand.hasCustomBrand ? brand.companyName : null,
    brandLogoBytes: brand.logoBytes,
    brandLogoMime: brand.logoMime,
  });

  const signedFileKey = await putPdfFile(env, `esign/signed/${req.id}-sealed.pdf`, sealedBytes, 'application/pdf');

  await run(
    env.DB,
    `UPDATE signature_requests
        SET status = 'completed', signed_file_key = ?, document_hash_sha256 = ?,
            audit_log_json = ?, completed_at = ?
      WHERE id = ? AND status IN ('pending', 'viewed')`,
    signedFileKey,
    documentHashSha256,
    JSON.stringify(auditLog),
    completedAt,
    req.id,
  );

  // Build final email attachments (always sealed PDF; plus separate custom attachment when configured)
  const base = req.template_title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `doc-${req.id}`;
  const attachments: OutgoingAttachment[] = [
    {
      filename: `${base}-signed-sealed.pdf`,
      contentType: 'application/pdf',
      content: sealedBytes,
    },
  ];
  if (deliveryMode === 'separate_attachment' && postAttachmentBytes && req.post_sign_attachment_name) {
    attachments.push({
      filename: req.post_sign_attachment_name,
      contentType: req.post_sign_attachment_content_type || 'application/octet-stream',
      content: postAttachmentBytes,
    });
  }

  const bookingUrl = resolveFullUrl(brand.publicBaseUrl ?? settings.appUrl, req.post_sign_booking_url);
  const customMessage = (req.post_sign_message ?? '').trim();
  const completedIso = new Date(completedAt).toISOString();
  const partyList = signerSummaries.map((s) => `${s.signerName} <${s.signerEmail}>`).join(', ');

  const textLines = [
    `Completed: ${req.template_title}`,
    '',
    `Document ID: ${documentId}`,
    `Signed by: ${partyList}`,
    `Completed (UTC): ${completedIso}`,
    `Finalized PDF SHA-256: ${documentHashSha256}`,
    '',
    mergePdfBytes
      ? `The finalized sealed PDF (including "${req.post_sign_attachment_name}" and the SHA-256 Certificate of Completion) is attached.`
      : postAttachmentBytes && req.post_sign_attachment_name
        ? `Both the finalized sealed PDF (with SHA-256 Certificate of Completion) and "${req.post_sign_attachment_name}" are attached.`
        : 'The signed PDF with the appended SHA-256 Certificate of Completion & Audit Trail is attached.',
  ];
  if (customMessage) textLines.push('', customMessage);
  if (bookingUrl) textLines.push('', `Schedule your kickoff call: ${bookingUrl}`);

  const brandHeaderHtml = renderBrandedEmailHeaderHtml(brand);
  const htmlBody = `<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.55;color:#111">
    ${brandHeaderHtml}
    <p><strong>Completed: ${escapeHtml(req.template_title)}</strong> (${escapeHtml(documentId)})</p>
    <p style="font-size:13px;color:#374151">
      <strong>Signed by:</strong> ${escapeHtml(partyList)}<br/>
      <strong>Completed (UTC):</strong> ${escapeHtml(completedIso)}<br/>
      <strong>Finalized PDF SHA-256:</strong> <code>${escapeHtml(documentHashSha256)}</code>
    </p>
    ${customMessage ? `<p>${escapeHtml(customMessage)}</p>` : ''}
    ${
      bookingUrl
        ? `<p style="margin:18px 0"><a href="${escapeHtml(bookingUrl)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">Schedule Your Kickoff Call</a></p>`
        : ''
    }
    <p style="font-size:12px;color:#555">${escapeHtml(
      mergePdfBytes
        ? `Attached: sealed agreement with "${req.post_sign_attachment_name}" merged and the SHA-256 Audit Certificate.`
        : postAttachmentBytes && req.post_sign_attachment_name
          ? `Attached: sealed agreement PDF and "${req.post_sign_attachment_name}".`
          : 'Attached: finalized sealed PDF with SHA-256 Audit Certificate.',
    )}</p>
  </div>`;

  // Deliver to all unique parties (every signer + sender's business mailbox) plus optional BCC archive recipients
  const recipients = new Map<string, { name: string; address: string }>();
  for (const s of signerSummaries) {
    recipients.set(normalizeAddress(s.signerEmail), { name: s.signerName, address: s.signerEmail });
  }
  recipients.set(normalizeAddress(req.mailbox_address), { name: req.sender_name, address: req.mailbox_address });

  const bccList = parseBccEmails(req.bcc_emails)
    .filter((addr) => !recipients.has(addr))
    .map((address) => ({ name: '', address }));

  const recipientValues = [...recipients.values()];
  const results = await Promise.all(
    recipientValues.map((recip, idx) =>
      sendTransactionalEmail(env, {
        mailboxId: req.mailbox_id,
        from: { name: req.sender_name, address: req.mailbox_address },
        to: [recip],
        // Include BCC archive/legal recipients on the first dispatch so each BCC address gets exactly one sealed copy.
        bcc: idx === 0 ? bccList : [],
        subject: `Completed: ${req.template_title} (${documentId})`,
        text: textLines.join('\n'),
        html: htmlBody,
        attachments,
      }),
    ),
  );

  await logActivity(env.DB, {
    userId: req.user_id,
    mailboxId: req.mailbox_id,
    eventType: 'document.signed',
    title: `${req.template_title} Signed & Sealed`,
    description: `Signed by ${partyList} · SHA-256 certificate ready${bccList.length ? ` · BCC sent to ${bccList.length}` : ''}`,
    actionUrl: '/esign',
  });

  return {
    id: req.id,
    status: 'completed',
    completedAt,
    documentHashSha256,
    downloadUrl: `/api/public/sign/${encodeURIComponent(signingToken)}/pdf?download=1`,
    emailSent: results.some((r) => r.sent),
    auditLog,
  };
}

export async function declinePublicSigning(
  env: Env,
  signingToken: string,
  meta: { reason?: string; ipAddress: string; userAgent: string },
): Promise<void> {
  const { req, current, isLegacy } = await resolvePublicToken(env.DB, signingToken);
  if (req.status === 'completed') throw conflict('Completed documents cannot be declined.');
  if (req.status === 'declined') return;

  const auditLog = parseJson<AuditLogEntry[]>(req.audit_log_json, []);
  auditLog.push({
    event: 'declined',
    timestampUtc: new Date().toISOString(),
    actorName: current.signer_name,
    actorEmail: current.signer_email,
    actorRole: current.role,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent.slice(0, 300),
    note: meta.reason?.trim().slice(0, 500) || undefined,
  });

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare("UPDATE signature_requests SET status = 'declined', audit_log_json = ? WHERE id = ?").bind(JSON.stringify(auditLog), req.id),
  ];
  if (!isLegacy) {
    stmts.push(env.DB.prepare("UPDATE signature_request_signers SET status = 'declined' WHERE id = ?").bind(current.id));
  }
  await env.DB.batch(stmts);
}

// ── AI Assistant Helpers (strictly scoped to logged-in user_id) ──────────────────────────────

export async function listSignatureTemplatesForAi(env: Env, user: SessionUser) {
  const templates = await listTemplates(env, user);
  return {
    count: templates.length,
    templates: templates.map((t) => ({
      id: t.id,
      title: t.title,
      description: t.description,
      mailboxAddress: t.mailboxAddress,
      fieldCount: t.fields.length,
      hasCountersignerFields: t.fields.some((f) => f.role === 'sender'),
      postSignAttachmentName: t.postSignAttachmentName,
      postSignBookingUrl: t.postSignBookingUrl,
      storageKind: t.storageKind,
    })),
  };
}

export async function createSignatureRequestForAi(
  env: Env,
  user: SessionUser,
  input: {
    templateId?: number;
    templateTitle?: string;
    signerName: string;
    signerEmail: string;
    countersignerName?: string;
    countersignerEmail?: string;
    mailboxId?: number | null;
  },
): Promise<SignatureRequest> {
  const templates = await listTemplates(env, user);
  let targetTemplate = input.templateId
    ? templates.find((t) => t.id === input.templateId)
    : input.templateTitle
      ? templates.find((t) => t.title.toLowerCase().includes(input.templateTitle!.toLowerCase().trim()))
      : templates[0];

  if (!targetTemplate) {
    const wantsPoa = /\b(poa|power\s+of\s+attorney)\b/i.test(input.templateTitle ?? '');
    targetTemplate = await createTemplate(env, user, {
      mailboxId: input.mailboxId,
      title: input.templateTitle?.trim() || (wantsPoa ? DEFAULT_POA_TITLE : 'Mutual Non-Disclosure Agreement'),
      description: wantsPoa ? DEFAULT_POA_DESCRIPTION : 'Auto-created starter Mutual NDA template.',
      mode: wantsPoa ? 'starter_poa' : 'starter_nda',
    });
  }

  const { request } = await createRequest(env, user, {
    templateId: targetTemplate.id,
    mailboxId: input.mailboxId ?? targetTemplate.mailboxId,
    signerName: input.signerName,
    signerEmail: input.signerEmail,
    countersignerName: input.countersignerName,
    countersignerEmail: input.countersignerEmail,
    sendEmail: false, // Draft-only invariant: AI inserts the link into an email draft for review.
  });
  return request;
}
