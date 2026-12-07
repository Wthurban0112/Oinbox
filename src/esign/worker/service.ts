// Multi-tenant DocuSeal-style Contracts & E-Sign service.
// Strictly enforces OpenInbox user session auth, user_id isolation, and mailbox access checks.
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
import type {
  AuditLogEntry,
  FieldSubmissionValue,
  PublicSigningRequest,
  SignatureField,
  SignatureRequest,
  SignatureRequestStatus,
  SignatureTemplate,
} from '../shared/types';
import { generateStarterNdaPdf, sealPdfWithFieldsAndCertificate } from './pdf';
import { deletePdfFile, getPdfFile, putPdfFile, storageKindOf } from './storage';

interface TemplateRow {
  id: number;
  user_id: number;
  mailbox_id: number;
  title: string;
  description: string;
  file_key: string;
  fields_json: string;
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
  viewed_at: number | null;
  completed_at: number | null;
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

function sanitizeFields(fields: SignatureField[]): SignatureField[] {
  const validTypes = new Set(['signature', 'initials', 'date', 'text']);
  return fields.slice(0, 100).map((f, idx) => ({
    id: (f.id || `field-${idx + 1}`).trim().slice(0, 64),
    type: validTypes.has(f.type) ? f.type : 'text',
    page: Math.max(1, Math.floor(Number(f.page) || 1)),
    x: Math.max(0, Math.min(0.96, Number(f.x) || 0)),
    y: Math.max(0, Math.min(0.96, Number(f.y) || 0)),
    width: Math.max(0.04, Math.min(1, Number(f.width) || 0.25)),
    height: Math.max(0.02, Math.min(0.5, Number(f.height) || 0.05)),
    label: (f.label || f.type).trim().slice(0, 80),
    required: Boolean(f.required),
  }));
}

async function resolveSendableMailbox(
  db: D1Database,
  user: SessionUser,
  mailboxId?: number | null,
): Promise<{ id: number; address: string; displayName: string }> {
  const access = await accessibleMailboxes(db, user);
  const chosenId = mailboxId ?? access.find((a) => a.canSend)?.mailboxId ?? access[0]?.mailboxId;
  if (!chosenId) throw badRequest('You need at least one mailbox before creating contracts.');
  const perm = await assertMailbox(db, user, chosenId);
  if (!perm.canSend) throw badRequest('You do not have permission to send from this mailbox.');
  const row = await first<{ id: number; address: string; display_name: string }>(
    db,
    'SELECT id, address, display_name FROM mailboxes WHERE id = ?',
    chosenId,
  );
  if (!row) throw notFound('Mailbox not found.');
  return { id: row.id, address: row.address, displayName: row.display_name || user.name || row.address };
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
    mode: 'upload' | 'starter_nda';
    pdfBase64?: string;
    fields?: SignatureField[];
    governingLaw?: string;
  },
): Promise<SignatureTemplate> {
  const mailbox = await resolveSendableMailbox(env.DB, user, input.mailboxId);
  const title = input.title.trim().slice(0, 160);
  if (!title) throw badRequest('Template title is required.');

  let pdfBytes: Uint8Array;
  let initialFields: SignatureField[] = input.fields ? sanitizeFields(input.fields) : [];

  if (input.mode === 'upload') {
    if (!input.pdfBase64?.trim()) throw badRequest('Please upload a PDF file.');
    const rawB64 = input.pdfBase64.replace(/^data:application\/pdf;base64,/i, '').trim();
    pdfBytes = new Uint8Array(Buffer.from(rawB64, 'base64'));
    if (pdfBytes.byteLength < 100) throw badRequest('Uploaded file is not a valid PDF.');
    const header = Buffer.from(pdfBytes.subarray(0, 5)).toString('ascii');
    if (!header.startsWith('%PDF-')) throw badRequest('Uploaded file must be a valid PDF (%PDF- header missing).');
  } else {
    const starter = await generateStarterNdaPdf({
      title,
      senderName: mailbox.displayName,
      senderEmail: mailbox.address,
      governingLaw: input.governingLaw,
    });
    pdfBytes = starter.bytes;
    if (!initialFields.length) initialFields = starter.defaultFields;
  }

  const id = newId();
  const relKey = `esign/templates/${id}.pdf`;
  const fileKey = await putPdfFile(env, relKey, pdfBytes);

  await run(
    env.DB,
    `INSERT INTO signature_templates (id, user_id, mailbox_id, title, description, file_key, fields_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    user.id,
    mailbox.id,
    title,
    (input.description ?? '').trim().slice(0, 2000),
    fileKey,
    JSON.stringify(initialFields),
    Date.now(),
  );

  const list = await listTemplates(env, user);
  const created = list.find((t) => t.id === id);
  if (!created) throw notFound('Template not found.');
  return created;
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
  await run(
    env.DB,
    'UPDATE signature_templates SET mailbox_id = ?, title = ?, description = ?, fields_json = ? WHERE id = ? AND user_id = ?',
    mailboxId,
    title,
    patch.description !== undefined ? patch.description.trim().slice(0, 2000) : existing.description,
    fieldsJson,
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
  await run(env.DB, 'DELETE FROM signature_templates WHERE id = ? AND user_id = ?', id, user.id);
  await deletePdfFile(env, existing.file_key).catch(() => undefined);
}

export async function getTemplatePdf(env: Env, user: SessionUser, id: number): Promise<{ bytes: Uint8Array; filename: string }> {
  const row = await first<TemplateRow>(env.DB, 'SELECT * FROM signature_templates WHERE id = ? AND user_id = ?', id, user.id);
  if (!row) throw notFound('Template not found.');
  const bytes = await getPdfFile(env, row.file_key);
  if (!bytes) throw notFound('Template PDF file could not be loaded.');
  const safeName = row.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `template-${row.id}`;
  return { bytes, filename: `${safeName}.pdf` };
}

// ── Signature Requests CRUD ──────────────────────────────────────────────────────────────────

interface JoinedRequestRow extends RequestRow {
  template_title: string;
  template_description: string;
  template_file_key: string;
  template_fields_json: string;
  mailbox_address: string;
  sender_name: string;
}

function toRequestSummary(r: JoinedRequestRow, appUrl: string | null): SignatureRequest {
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
    signedFileKey: r.signed_file_key,
    documentHashSha256: r.document_hash_sha256,
    auditLog: parseJson<AuditLogEntry[]>(r.audit_log_json, []),
    viewedAt: r.viewed_at,
    completedAt: r.completed_at,
    createdAt: r.created_at,
    originalPdfUrl: `/api/esign/requests/${r.id}/pdf?variant=original`,
    signedPdfUrl: r.signed_file_key ? `/api/esign/requests/${r.id}/pdf?variant=signed` : null,
  };
}

const JOINED_REQUEST_SQL = `
  SELECT r.*, t.title AS template_title, t.description AS template_description,
         t.file_key AS template_file_key, t.fields_json AS template_fields_json,
         m.address AS mailbox_address, COALESCE(NULLIF(m.display_name, ''), u.name, u.email) AS sender_name
    FROM signature_requests r
    JOIN signature_templates t ON t.id = r.template_id
    JOIN mailboxes m ON m.id = r.mailbox_id
    JOIN users u ON u.id = r.user_id`;

export async function listRequests(env: Env, user: SessionUser, limit = 100): Promise<SignatureRequest[]> {
  const settings = await loadSettings(env.DB);
  const rows = await all<JoinedRequestRow>(
    env.DB,
    `${JOINED_REQUEST_SQL} WHERE r.user_id = ? ORDER BY r.created_at DESC LIMIT ?`,
    user.id,
    Math.min(Math.max(limit, 1), 200),
  );
  return rows.map((r) => toRequestSummary(r, settings.appUrl));
}

export async function getRequest(env: Env, user: SessionUser, id: number): Promise<SignatureRequest> {
  const settings = await loadSettings(env.DB);
  const row = await first<JoinedRequestRow>(env.DB, `${JOINED_REQUEST_SQL} WHERE r.id = ? AND r.user_id = ?`, id, user.id);
  if (!row) throw notFound('Signature request not found.');
  return toRequestSummary(row, settings.appUrl);
}

export async function createRequest(
  env: Env,
  user: SessionUser,
  input: {
    templateId: number;
    mailboxId?: number | null;
    signerName: string;
    signerEmail: string;
    sendEmail?: boolean;
    message?: string;
    ipAddress?: string;
    userAgent?: string;
  },
): Promise<{ request: SignatureRequest; emailSent: boolean }> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const tpl = await first<TemplateRow>(db, 'SELECT * FROM signature_templates WHERE id = ? AND user_id = ?', input.templateId, user.id);
  if (!tpl) throw notFound('Signature template not found.');

  const mailbox = await resolveSendableMailbox(db, user, input.mailboxId ?? tpl.mailbox_id);
  const signerName = input.signerName.trim().slice(0, 120);
  const signerEmail = normalizeAddress(input.signerEmail);
  if (!signerName) throw badRequest('Signer name is required.');
  if (!isValidAddress(signerEmail)) throw badRequest('Please enter a valid signer email address.');

  const id = newId();
  const signingToken = randomToken(32);
  const now = Date.now();
  const auditLog: AuditLogEntry[] = [
    {
      event: 'created',
      timestampUtc: new Date(now).toISOString(),
      actorName: mailbox.displayName,
      actorEmail: mailbox.address,
      ipAddress: input.ipAddress ?? '',
      userAgent: (input.userAgent ?? '').slice(0, 300),
    },
  ];

  await run(
    db,
    `INSERT INTO signature_requests
      (id, template_id, user_id, mailbox_id, signer_name, signer_email, signing_token, status, audit_log_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    id,
    tpl.id,
    user.id,
    mailbox.id,
    signerName,
    signerEmail,
    signingToken,
    JSON.stringify(auditLog),
    now,
  );

  let emailSent = false;
  if (input.sendEmail) {
    const signUrl = publicSignUrl(settings.appUrl, signingToken);
    const note = (input.message ?? '').trim();
    const text = [
      `Hi ${signerName},`,
      '',
      `${mailbox.displayName} has sent you "${tpl.title}" to review and sign electronically.`,
      note ? `\n${note}` : '',
      '',
      `Review & sign here: ${signUrl}`,
    ]
      .filter((l, i, arr) => l !== '' || arr[i - 1] !== '')
      .join('\n');

    const html = `<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.55;color:#111">
      <p>Hi ${escapeHtml(signerName)},</p>
      <p><strong>${escapeHtml(mailbox.displayName)}</strong> has sent you <strong>${escapeHtml(tpl.title)}</strong> to review and sign electronically.</p>
      ${note ? `<blockquote style="border-left:3px solid #d1d5db;margin:12px 0;padding:4px 12px;color:#374151">${escapeHtml(note)}</blockquote>` : ''}
      <p><a href="${escapeHtml(signUrl)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">Review &amp; Sign Document</a></p>
      <p style="font-size:12px;color:#555">Or open: ${escapeHtml(signUrl)}</p>
    </div>`;

    const res = await sendTransactionalEmail(env, {
      mailboxId: mailbox.id,
      from: { name: mailbox.displayName, address: mailbox.address },
      to: [{ name: signerName, address: signerEmail }],
      subject: `Signature requested: ${tpl.title}`,
      text,
      html,
    });
    emailSent = res.sent;
    if (res.sent) {
      auditLog.push({
        event: 'sent',
        timestampUtc: new Date().toISOString(),
        actorName: mailbox.displayName,
        actorEmail: mailbox.address,
        ipAddress: input.ipAddress ?? '',
        userAgent: (input.userAgent ?? '').slice(0, 300),
        note: `Emailed to ${signerEmail}`,
      });
      await run(db, 'UPDATE signature_requests SET audit_log_json = ? WHERE id = ?', JSON.stringify(auditLog), id);
    }
  }

  return { request: await getRequest(env, user, id), emailSent };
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

export async function getPublicSigningRequest(
  env: Env,
  signingToken: string,
  meta: { ipAddress: string; userAgent: string },
): Promise<PublicSigningRequest> {
  const settings = await loadSettings(env.DB);
  const row = await first<JoinedRequestRow>(env.DB, `${JOINED_REQUEST_SQL} WHERE r.signing_token = ?`, signingToken);
  if (!row) throw notFound('Signing link not found.');

  let status = row.status;
  let viewedAt = row.viewed_at;
  const auditLog = parseJson<AuditLogEntry[]>(row.audit_log_json, []);

  // Record first view timestamp, IP, and User-Agent.
  if (status === 'pending') {
    const now = Date.now();
    status = 'viewed';
    viewedAt = now;
    auditLog.push({
      event: 'viewed',
      timestampUtc: new Date(now).toISOString(),
      actorName: row.signer_name,
      actorEmail: row.signer_email,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent.slice(0, 300),
    });
    await run(
      env.DB,
      "UPDATE signature_requests SET status = 'viewed', viewed_at = ?, audit_log_json = ? WHERE id = ? AND status = 'pending'",
      now,
      JSON.stringify(auditLog),
      row.id,
    );
  }

  return {
    id: row.id,
    templateTitle: row.template_title,
    templateDescription: row.template_description,
    senderName: row.sender_name,
    senderEmail: row.mailbox_address,
    signerName: row.signer_name,
    signerEmail: row.signer_email,
    status,
    fields: parseJson<SignatureField[]>(row.template_fields_json, []),
    documentHashSha256: row.document_hash_sha256,
    auditLog,
    viewedAt,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    pdfUrl: `/api/public/sign/${encodeURIComponent(signingToken)}/pdf`,
    instanceName: settings.instanceName,
  };
}

export async function getPublicSigningPdf(env: Env, signingToken: string): Promise<{ bytes: Uint8Array; filename: string }> {
  const row = await first<JoinedRequestRow>(env.DB, `${JOINED_REQUEST_SQL} WHERE r.signing_token = ?`, signingToken);
  if (!row) throw notFound('Signing link not found.');
  const useSigned = row.status === 'completed' && Boolean(row.signed_file_key);
  const key = useSigned ? row.signed_file_key! : row.template_file_key;
  const bytes = await getPdfFile(env, key);
  if (!bytes) throw notFound('Document PDF could not be loaded.');
  const base = row.template_title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `doc-${row.id}`;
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
  },
): Promise<{
  id: number;
  status: 'completed';
  completedAt: number;
  documentHashSha256: string;
  downloadUrl: string;
  emailSent: boolean;
  auditLog: AuditLogEntry[];
}> {
  if (!input.consentAccepted) throw badRequest('You must agree to the electronic signature disclosure before signing.');
  const row = await first<JoinedRequestRow>(env.DB, `${JOINED_REQUEST_SQL} WHERE r.signing_token = ?`, signingToken);
  if (!row) throw notFound('Signing link not found.');
  if (row.status === 'completed') throw conflict('This document has already been completed.');
  if (row.status === 'declined') throw conflict('This signature request was declined.');

  const fields = parseJson<SignatureField[]>(row.template_fields_json, []);
  const subMap = new Map(input.submissions.map((s) => [s.fieldId, s]));
  for (const f of fields) {
    if (f.required) {
      const sub = subMap.get(f.id);
      if (!sub || !sub.value.trim()) {
        throw badRequest(`Please complete the required "${f.label}" field.`);
      }
    }
  }
  if (fields.length === 0 && input.submissions.length === 0) {
    throw badRequest('Please provide your signature before submitting.');
  }

  const originalBytes = await getPdfFile(env, row.template_file_key);
  if (!originalBytes) throw notFound('Original PDF document could not be loaded.');

  const signerName = (input.signerName?.trim() || row.signer_name).slice(0, 120);
  const completedAt = Date.now();
  const auditLog = parseJson<AuditLogEntry[]>(row.audit_log_json, []);
  auditLog.push({
    event: 'completed',
    timestampUtc: new Date(completedAt).toISOString(),
    actorName: signerName,
    actorEmail: row.signer_email,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent.slice(0, 300),
  });

  const documentId = `DOC-${row.id}`;
  const { sealedBytes, documentHashSha256 } = await sealPdfWithFieldsAndCertificate(originalBytes, {
    documentId,
    title: row.template_title,
    senderName: row.sender_name,
    senderEmail: row.mailbox_address,
    signerName,
    signerEmail: row.signer_email,
    fields,
    submissions: input.submissions,
    createdAt: row.created_at,
    viewedAt: row.viewed_at,
    completedAt,
    signerIp: input.ipAddress,
    signerUserAgent: input.userAgent,
    auditLog,
  });

  const signedFileKey = await putPdfFile(env, `esign/signed/${row.id}-sealed.pdf`, sealedBytes);

  await run(
    env.DB,
    `UPDATE signature_requests
        SET status = 'completed', signer_name = ?, signed_file_key = ?, document_hash_sha256 = ?,
            audit_log_json = ?, completed_at = ?
      WHERE id = ? AND status IN ('pending', 'viewed')`,
    signerName,
    signedFileKey,
    documentHashSha256,
    JSON.stringify(auditLog),
    completedAt,
    row.id,
  );

  // Email finalized sealed PDF to BOTH the sender's business mailbox and the signer.
  const base = row.template_title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `doc-${row.id}`;
  const pdfAttachment = {
    filename: `${base}-signed-sealed.pdf`,
    contentType: 'application/pdf',
    content: sealedBytes,
  };
  const completedIso = new Date(completedAt).toISOString();
  const bodyText = [
    `Completed: ${row.template_title}`,
    '',
    `Document ID: ${documentId}`,
    `Signed by: ${signerName} <${row.signer_email}>`,
    `Completed (UTC): ${completedIso}`,
    `Finalized PDF SHA-256: ${documentHashSha256}`,
    '',
    'The signed PDF with the appended Certificate of Completion & Audit Trail is attached.',
  ].join('\n');

  const [signerSend] = await Promise.all([
    sendTransactionalEmail(env, {
      mailboxId: row.mailbox_id,
      from: { name: row.sender_name, address: row.mailbox_address },
      to: [{ name: signerName, address: row.signer_email }],
      subject: `Completed: ${row.template_title} (${documentId})`,
      text: bodyText,
      attachments: [pdfAttachment],
    }),
    sendTransactionalEmail(env, {
      mailboxId: row.mailbox_id,
      from: { name: row.sender_name, address: row.mailbox_address },
      to: [{ name: row.sender_name, address: row.mailbox_address }],
      subject: `Signed by ${signerName}: ${row.template_title} (${documentId})`,
      text: bodyText,
      attachments: [pdfAttachment],
    }),
  ]);

  return {
    id: row.id,
    status: 'completed',
    completedAt,
    documentHashSha256,
    downloadUrl: `/api/public/sign/${encodeURIComponent(signingToken)}/pdf?download=1`,
    emailSent: signerSend.sent,
    auditLog,
  };
}

export async function declinePublicSigning(
  env: Env,
  signingToken: string,
  meta: { reason?: string; ipAddress: string; userAgent: string },
): Promise<void> {
  const row = await first<JoinedRequestRow>(env.DB, `${JOINED_REQUEST_SQL} WHERE r.signing_token = ?`, signingToken);
  if (!row) throw notFound('Signing link not found.');
  if (row.status === 'completed') throw conflict('Completed documents cannot be declined.');
  if (row.status === 'declined') return;

  const auditLog = parseJson<AuditLogEntry[]>(row.audit_log_json, []);
  auditLog.push({
    event: 'declined',
    timestampUtc: new Date().toISOString(),
    actorName: row.signer_name,
    actorEmail: row.signer_email,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent.slice(0, 300),
    note: meta.reason?.trim().slice(0, 500) || undefined,
  });

  await run(env.DB, "UPDATE signature_requests SET status = 'declined', audit_log_json = ? WHERE id = ?", JSON.stringify(auditLog), row.id);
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
    mailboxId?: number | null;
  },
): Promise<SignatureRequest> {
  const templates = await listTemplates(env, user);
  let targetTemplate = input.templateId
    ? templates.find((t) => t.id === input.templateId)
    : input.templateTitle
      ? templates.find((t) => t.title.toLowerCase().includes(input.templateTitle!.toLowerCase().trim()))
      : templates[0];

  // If the user has no matching template yet (e.g. asks "Draft an NDA reply"), automatically create
  // a reusable Mutual NDA starter template with placed fields so the AI workflow succeeds out of the box.
  if (!targetTemplate) {
    targetTemplate = await createTemplate(env, user, {
      mailboxId: input.mailboxId,
      title: input.templateTitle?.trim() || 'Mutual Non-Disclosure Agreement',
      description: 'Auto-created starter Mutual NDA template.',
      mode: 'starter_nda',
    });
  }

  const { request } = await createRequest(env, user, {
    templateId: targetTemplate.id,
    mailboxId: input.mailboxId ?? targetTemplate.mailboxId,
    signerName: input.signerName,
    signerEmail: input.signerEmail,
    sendEmail: false, // Draft-only invariant: AI inserts the link into an email draft for review.
  });
  return request;
}
