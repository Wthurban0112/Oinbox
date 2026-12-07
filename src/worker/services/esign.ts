// Phase 2: E-Signatures & Cryptographic Audit Trail domain service.
// Supports NDA generation, uploaded PDF templates, R2 document storage, public /sign/:token
// flow, SHA-256 sealing, audit trail persistence, and completion email delivery.
import { Buffer } from 'node:buffer';
import type { Env } from '../env';
import type { SessionUser } from '../types';
import { all, first, run } from '../db/db';
import { loadSettings } from '../db/settings';
import { accessibleMailboxes, assertMailbox } from '../auth/access';
import { randomToken, sha256Hex } from '../lib/crypto';
import { badRequest, conflict, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { isValidAddress, normalizeAddress } from '../mail/address';
import { escapeHtml } from '../mail/html';
import { getDocument, putDocument, type DocStorageBackend } from './doc-storage';
import { applySignatureAndAuditCertificate, generateNdaPdf, type AuditEventSnapshot } from './pdf-esign';
import { sendTransactionalEmail } from './send';

const MAX_UPLOAD_PDF_BYTES = 10 * 1024 * 1024; // 10 MB on R2

export interface SignatureRequestRow {
  id: number;
  envelope_id: string;
  token: string;
  user_id: number;
  mailbox_id: number;
  thread_id: number | null;
  title: string;
  message: string;
  sender_name: string;
  sender_email: string;
  signer_name: string;
  signer_email: string;
  status: 'pending' | 'viewed' | 'signed' | 'voided' | 'expired';
  storage_backend: DocStorageBackend;
  original_pdf_key: string;
  original_sha256: string;
  signed_pdf_key: string | null;
  signed_sha256: string | null;
  certificate_sha256: string | null;
  signature_type: 'drawn' | 'typed' | null;
  signature_text: string | null;
  signer_ip: string | null;
  signer_user_agent: string | null;
  signed_at: number | null;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface AuditEventRow {
  id: number;
  request_id: number;
  event_type: 'created' | 'sent' | 'viewed' | 'signed' | 'completed' | 'voided';
  actor_name: string;
  actor_email: string;
  ip_address: string;
  user_agent: string;
  document_sha256: string;
  metadata_json: string;
  created_at: number;
}

export interface SignatureRequestSummary {
  id: number;
  envelopeId: string;
  title: string;
  message: string;
  senderName: string;
  senderEmail: string;
  signerName: string;
  signerEmail: string;
  status: SignatureRequestRow['status'];
  storageBackend: DocStorageBackend;
  originalSha256: string;
  signedSha256: string | null;
  certificateSha256: string | null;
  signatureType: 'drawn' | 'typed' | null;
  signedAt: number | null;
  expiresAt: number | null;
  createdAt: number;
  signingUrl: string;
  pdfUrl: string;
  signedPdfUrl: string | null;
  threadId: number | null;
}

export interface SignatureRequestDetail extends SignatureRequestSummary {
  auditEvents: Array<{
    id: number;
    eventType: AuditEventRow['event_type'];
    actorName: string;
    actorEmail: string;
    ipAddress: string;
    userAgent: string;
    documentSha256: string;
    createdAt: number;
  }>;
}

function makeEnvelopeId(): string {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = randomToken(5).replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase().padEnd(6, 'X');
  return `ENV-${date}-${suffix}`;
}

export function publicSignUrl(appUrl: string | null, token: string): string {
  const base = (appUrl ?? '').replace(/\/+$/, '');
  return base ? `${base}/sign/${token}` : `/sign/${token}`;
}

function toSummary(r: SignatureRequestRow, appUrl: string | null): SignatureRequestSummary {
  return {
    id: r.id,
    envelopeId: r.envelope_id,
    title: r.title,
    message: r.message,
    senderName: r.sender_name,
    senderEmail: r.sender_email,
    signerName: r.signer_name,
    signerEmail: r.signer_email,
    status: r.status,
    storageBackend: r.storage_backend,
    originalSha256: r.original_sha256,
    signedSha256: r.signed_sha256,
    certificateSha256: r.certificate_sha256,
    signatureType: r.signature_type,
    signedAt: r.signed_at,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
    signingUrl: publicSignUrl(appUrl, r.token),
    pdfUrl: `/api/esign/requests/${r.id}/pdf?variant=original`,
    signedPdfUrl: r.signed_pdf_key ? `/api/esign/requests/${r.id}/pdf?variant=signed` : null,
    threadId: r.thread_id,
  };
}

async function resolveSenderMailbox(
  db: D1Database,
  user: SessionUser,
  mailboxId?: number | null,
): Promise<{ id: number; address: string; displayName: string }> {
  const access = await accessibleMailboxes(db, user);
  const chosenId = mailboxId ?? access.find((a) => a.canSend)?.mailboxId ?? access[0]?.mailboxId;
  if (!chosenId) throw badRequest('No mailbox available to send signature requests.');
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

export interface CreateSignatureRequestInput {
  mailboxId?: number | null;
  threadId?: number | null;
  mode: 'nda' | 'upload';
  title?: string;
  message?: string;
  signerName: string;
  signerEmail: string;
  senderCompany?: string;
  counterpartyCompany?: string;
  governingLaw?: string;
  termYears?: number;
  purpose?: string;
  customTerms?: string;
  pdfBase64?: string;
  sendEmail?: boolean;
  expiresInDays?: number;
  ipAddress?: string;
  userAgent?: string;
}

export async function createSignatureRequest(
  env: Env,
  user: SessionUser,
  input: CreateSignatureRequestInput,
): Promise<{ request: SignatureRequestDetail; emailSent: boolean }> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const mailbox = await resolveSenderMailbox(db, user, input.mailboxId);

  const signerName = input.signerName.trim().slice(0, 120);
  const signerEmail = normalizeAddress(input.signerEmail);
  if (!signerName) throw badRequest('Signer name is required.');
  if (!isValidAddress(signerEmail)) throw badRequest('Please enter a valid signer email address.');

  let pdfBytes: Uint8Array;
  let originalSha256: string;
  let title = (input.title ?? '').trim().slice(0, 180);

  if (input.mode === 'upload') {
    if (!input.pdfBase64?.trim()) throw badRequest('Please upload a PDF document.');
    const rawB64 = input.pdfBase64.replace(/^data:application\/pdf;base64,/i, '').trim();
    pdfBytes = new Uint8Array(Buffer.from(rawB64, 'base64'));
    if (pdfBytes.byteLength < 100) throw badRequest('Uploaded file does not look like a valid PDF.');
    if (pdfBytes.byteLength > MAX_UPLOAD_PDF_BYTES) throw badRequest('PDF exceeds the 10 MB size limit.');
    const header = Buffer.from(pdfBytes.subarray(0, 5)).toString('ascii');
    if (!header.startsWith('%PDF-')) throw badRequest('Uploaded file must be a valid PDF (%PDF- header missing).');
    originalSha256 = await sha256Hex(pdfBytes);
    if (!title) title = 'Document for Electronic Signature';
  } else {
    if (!title) {
      title = input.counterpartyCompany?.trim()
        ? `Mutual NDA — ${input.counterpartyCompany.trim()}`
        : `Mutual NDA — ${signerName}`;
    }
    const generated = await generateNdaPdf({
      title,
      senderName: mailbox.displayName,
      senderEmail: mailbox.address,
      senderCompany: input.senderCompany,
      signerName,
      signerEmail,
      counterpartyCompany: input.counterpartyCompany,
      governingLaw: input.governingLaw,
      termYears: input.termYears,
      purpose: input.purpose,
      customTerms: input.customTerms,
    });
    pdfBytes = generated.bytes;
    originalSha256 = generated.sha256;
  }

  const id = newId();
  const envelopeId = makeEnvelopeId();
  const token = randomToken(32);
  const originalKey = `esign/${envelopeId}/original.pdf`;
  const storageBackend = await putDocument(env, originalKey, pdfBytes, 'application/pdf');
  const now = Date.now();
  const expiresDays = Math.min(Math.max(Number(input.expiresInDays) || 30, 1), 365);
  const expiresAt = now + expiresDays * 24 * 60 * 60 * 1000;
  const message = (input.message ?? '').trim().slice(0, 2000);

  const createdEventId = newId();
  await db.batch([
    db
      .prepare(
        `INSERT INTO signature_requests
          (id, envelope_id, token, user_id, mailbox_id, thread_id, title, message, sender_name, sender_email, signer_name, signer_email,
           status, storage_backend, original_pdf_key, original_sha256, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        envelopeId,
        token,
        user.id,
        mailbox.id,
        input.threadId ?? null,
        title,
        message,
        mailbox.displayName,
        mailbox.address,
        signerName,
        signerEmail,
        storageBackend,
        originalKey,
        originalSha256,
        expiresAt,
        now,
        now,
      ),
    db
      .prepare(
        `INSERT INTO signature_audit_events (id, request_id, event_type, actor_name, actor_email, ip_address, user_agent, document_sha256, metadata_json, created_at)
         VALUES (?, ?, 'created', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        createdEventId,
        id,
        mailbox.displayName,
        mailbox.address,
        input.ipAddress ?? '',
        (input.userAgent ?? '').slice(0, 300),
        originalSha256,
        JSON.stringify({ mode: input.mode, storageBackend }),
        now,
      ),
  ]);

  let emailSent = false;
  if (input.sendEmail) {
    const signingUrl = publicSignUrl(settings.appUrl, token);
    const emailText = [
      `Hi ${signerName},`,
      '',
      `${mailbox.displayName} has sent you "${title}" to review and sign electronically.`,
      message ? `\nMessage from ${mailbox.displayName}:\n${message}` : '',
      '',
      `Review & sign document: ${signingUrl}`,
      '',
      `Envelope ID: ${envelopeId}`,
      `Original Document SHA-256: ${originalSha256}`,
    ]
      .filter((line, i, arr) => line !== '' || arr[i - 1] !== '')
      .join('\n');

    const emailHtml = `<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.55;color:#111">
      <p>Hi ${escapeHtml(signerName)},</p>
      <p><strong>${escapeHtml(mailbox.displayName)}</strong> has sent you <strong>${escapeHtml(title)}</strong> to review and sign electronically.</p>
      ${message ? `<blockquote style="border-left:3px solid #d1d5db;margin:12px 0;padding:4px 12px;color:#374151">${escapeHtml(message)}</blockquote>` : ''}
      <p><a href="${escapeHtml(signingUrl)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">Review &amp; Sign Document</a></p>
      <p style="font-size:12px;color:#555">Envelope ID: <code>${escapeHtml(envelopeId)}</code><br/>Original SHA-256: <code>${escapeHtml(originalSha256)}</code></p>
    </div>`;

    const res = await sendTransactionalEmail(env, {
      mailboxId: mailbox.id,
      from: { name: mailbox.displayName, address: mailbox.address },
      to: [{ name: signerName, address: signerEmail }],
      subject: `Signature requested: ${title}`,
      text: emailText,
      html: emailHtml,
    });
    emailSent = res.sent;
    if (res.sent) {
      await run(
        db,
        `INSERT INTO signature_audit_events (id, request_id, event_type, actor_name, actor_email, ip_address, user_agent, document_sha256, metadata_json, created_at)
         VALUES (?, ?, 'sent', ?, ?, ?, ?, ?, ?, ?)`,
        newId(),
        id,
        mailbox.displayName,
        mailbox.address,
        input.ipAddress ?? '',
        (input.userAgent ?? '').slice(0, 300),
        originalSha256,
        JSON.stringify({ recipient: signerEmail, provider: res.provider ?? null }),
        Date.now(),
      );
    }
  }

  const detail = await getSignatureRequestDetail(env, user, id);
  return { request: detail, emailSent };
}

export async function listSignatureRequests(env: Env, user: SessionUser, limit = 50): Promise<SignatureRequestSummary[]> {
  const settings = await loadSettings(env.DB);
  const rows = await all<SignatureRequestRow>(
    env.DB,
    'SELECT * FROM signature_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT ?',
    user.id,
    Math.min(Math.max(limit, 1), 200),
  );
  return rows.map((r) => toSummary(r, settings.appUrl));
}

export async function getSignatureRequestDetail(env: Env, user: SessionUser, id: number): Promise<SignatureRequestDetail> {
  const settings = await loadSettings(env.DB);
  const row = await first<SignatureRequestRow>(env.DB, 'SELECT * FROM signature_requests WHERE id = ? AND user_id = ?', id, user.id);
  if (!row) throw notFound('Signature request not found.');
  const events = await all<AuditEventRow>(env.DB, 'SELECT * FROM signature_audit_events WHERE request_id = ? ORDER BY created_at ASC', row.id);
  return {
    ...toSummary(row, settings.appUrl),
    auditEvents: events.map((e) => ({
      id: e.id,
      eventType: e.event_type,
      actorName: e.actor_name,
      actorEmail: e.actor_email,
      ipAddress: e.ip_address,
      userAgent: e.user_agent,
      documentSha256: e.document_sha256,
      createdAt: e.created_at,
    })),
  };
}

export async function getSignatureRequestPdf(
  env: Env,
  user: SessionUser,
  id: number,
  variant: 'original' | 'signed',
): Promise<{ bytes: Uint8Array; filename: string }> {
  const row = await first<SignatureRequestRow>(env.DB, 'SELECT * FROM signature_requests WHERE id = ? AND user_id = ?', id, user.id);
  if (!row) throw notFound('Signature request not found.');
  const key = variant === 'signed' && row.signed_pdf_key ? row.signed_pdf_key : row.original_pdf_key;
  const bytes = await getDocument(env, row.storage_backend, key);
  if (!bytes) throw notFound('Stored PDF document could not be found.');
  const safeBase = row.envelope_id.toLowerCase();
  return {
    bytes,
    filename: variant === 'signed' && row.signed_pdf_key ? `${safeBase}-signed-certified.pdf` : `${safeBase}-original.pdf`,
  };
}

export async function voidSignatureRequest(
  env: Env,
  user: SessionUser,
  id: number,
  meta: { ipAddress?: string; userAgent?: string } = {},
): Promise<void> {
  const row = await first<SignatureRequestRow>(env.DB, 'SELECT * FROM signature_requests WHERE id = ? AND user_id = ?', id, user.id);
  if (!row) throw notFound('Signature request not found.');
  if (row.status === 'signed') throw conflict('Signed documents cannot be voided.');
  if (row.status === 'voided') return;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE signature_requests SET status = 'voided', updated_at = ? WHERE id = ?").bind(now, id),
    env.DB
      .prepare(
        `INSERT INTO signature_audit_events (id, request_id, event_type, actor_name, actor_email, ip_address, user_agent, document_sha256, metadata_json, created_at)
         VALUES (?, ?, 'voided', ?, ?, ?, ?, ?, '{}', ?)`,
      )
      .bind(newId(), id, user.name || user.email, user.email, meta.ipAddress ?? '', (meta.userAgent ?? '').slice(0, 300), row.original_sha256, now),
  ]);
}

// ── Public signing endpoints (/api/public/sign/:token) ───────────────────────────────────────

export interface PublicSigningView {
  envelopeId: string;
  title: string;
  message: string;
  senderName: string;
  senderEmail: string;
  signerName: string;
  signerEmail: string;
  status: SignatureRequestRow['status'];
  originalSha256: string;
  signedSha256: string | null;
  certificateSha256: string | null;
  signedAt: number | null;
  expiresAt: number | null;
  pdfUrl: string;
  instanceName: string;
  auditEvents: Array<{
    eventType: AuditEventRow['event_type'];
    actorName: string;
    actorEmail: string;
    ipAddress: string;
    documentSha256: string;
    createdAt: number;
  }>;
}

export async function getPublicSigningEnvelope(
  env: Env,
  token: string,
  meta: { ipAddress: string; userAgent: string },
): Promise<PublicSigningView> {
  const db = env.DB;
  const settings = await loadSettings(db);
  const row = await first<SignatureRequestRow>(db, 'SELECT * FROM signature_requests WHERE token = ?', token);
  if (!row) throw notFound('Signing link not found.');

  let status = row.status;
  if ((status === 'pending' || status === 'viewed') && row.expires_at && row.expires_at < Date.now()) {
    status = 'expired';
    await run(db, "UPDATE signature_requests SET status = 'expired', updated_at = ? WHERE id = ?", Date.now(), row.id);
  } else if (status === 'pending') {
    const now = Date.now();
    status = 'viewed';
    await db.batch([
      db.prepare("UPDATE signature_requests SET status = 'viewed', updated_at = ? WHERE id = ? AND status = 'pending'").bind(now, row.id),
      db
        .prepare(
          `INSERT INTO signature_audit_events (id, request_id, event_type, actor_name, actor_email, ip_address, user_agent, document_sha256, metadata_json, created_at)
           VALUES (?, ?, 'viewed', ?, ?, ?, ?, ?, '{}', ?)`,
        )
        .bind(newId(), row.id, row.signer_name, row.signer_email, meta.ipAddress, meta.userAgent.slice(0, 300), row.original_sha256, now),
    ]);
  }

  const events = await all<AuditEventRow>(db, 'SELECT * FROM signature_audit_events WHERE request_id = ? ORDER BY created_at ASC', row.id);
  return {
    envelopeId: row.envelope_id,
    title: row.title,
    message: row.message,
    senderName: row.sender_name,
    senderEmail: row.sender_email,
    signerName: row.signer_name,
    signerEmail: row.signer_email,
    status,
    originalSha256: row.original_sha256,
    signedSha256: row.signed_sha256,
    certificateSha256: row.certificate_sha256,
    signedAt: row.signed_at,
    expiresAt: row.expires_at,
    pdfUrl: `/api/public/sign/${token}/pdf`,
    instanceName: settings.instanceName,
    auditEvents: events.map((e) => ({
      eventType: e.event_type,
      actorName: e.actor_name,
      actorEmail: e.actor_email,
      ipAddress: e.ip_address,
      documentSha256: e.document_sha256,
      createdAt: e.created_at,
    })),
  };
}

export async function getPublicSigningPdf(env: Env, token: string): Promise<{ bytes: Uint8Array; filename: string }> {
  const row = await first<SignatureRequestRow>(env.DB, 'SELECT * FROM signature_requests WHERE token = ?', token);
  if (!row) throw notFound('Signing link not found.');
  const key = row.status === 'signed' && row.signed_pdf_key ? row.signed_pdf_key : row.original_pdf_key;
  const bytes = await getDocument(env, row.storage_backend, key);
  if (!bytes) throw notFound('Document PDF not found.');
  const suffix = row.status === 'signed' ? 'signed-certified' : 'original';
  return { bytes, filename: `${row.envelope_id.toLowerCase()}-${suffix}.pdf` };
}

export async function completePublicSignature(
  env: Env,
  token: string,
  input: {
    signerName: string;
    signatureType: 'drawn' | 'typed';
    signatureData: string;
    consentAccepted: boolean;
    ipAddress: string;
    userAgent: string;
  },
): Promise<{
  envelopeId: string;
  status: 'signed';
  signedAt: number;
  originalSha256: string;
  signedSha256: string;
  certificateSha256: string;
  downloadUrl: string;
  emailSent: boolean;
}> {
  if (!input.consentAccepted) throw badRequest('You must agree to the electronic signature disclosure before signing.');
  const db = env.DB;
  const row = await first<SignatureRequestRow>(db, 'SELECT * FROM signature_requests WHERE token = ?', token);
  if (!row) throw notFound('Signing link not found.');
  if (row.status === 'signed') throw conflict('This document has already been signed.');
  if (row.status === 'voided') throw conflict('This signature request has been voided by the sender.');
  if (row.expires_at && row.expires_at < Date.now()) throw conflict('This signing link has expired.');

  const signerName = (input.signerName || row.signer_name).trim().slice(0, 120);
  if (!signerName) throw badRequest('Signer name is required.');
  if (input.signatureType !== 'drawn' && input.signatureType !== 'typed') throw badRequest('Invalid signature type.');
  if (!input.signatureData?.trim()) throw badRequest('Signature is required.');

  const originalBytes = await getDocument(env, row.storage_backend, row.original_pdf_key);
  if (!originalBytes) throw notFound('Original PDF document could not be loaded.');

  const signedAt = Date.now();
  const existingEvents = await all<AuditEventRow>(db, 'SELECT * FROM signature_audit_events WHERE request_id = ? ORDER BY created_at ASC', row.id);
  const snapshots: AuditEventSnapshot[] = [
    ...existingEvents.map((e) => ({
      eventType: e.event_type,
      actorName: e.actor_name,
      actorEmail: e.actor_email,
      ipAddress: e.ip_address,
      userAgent: e.user_agent,
      documentSha256: e.document_sha256,
      createdAt: e.created_at,
    })),
    {
      eventType: 'signed',
      actorName: signerName,
      actorEmail: row.signer_email,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      documentSha256: row.original_sha256,
      createdAt: signedAt,
    },
  ];

  const { signedBytes, signedSha256, certificateSha256 } = await applySignatureAndAuditCertificate(originalBytes, {
    envelopeId: row.envelope_id,
    title: row.title,
    senderName: row.sender_name,
    senderEmail: row.sender_email,
    signerName,
    signerEmail: row.signer_email,
    signatureType: input.signatureType,
    signatureData: input.signatureData,
    signedAt,
    signerIp: input.ipAddress,
    signerUserAgent: input.userAgent,
    originalSha256: row.original_sha256,
    auditEvents: snapshots,
  });

  const signedKey = `esign/${row.envelope_id}/signed-certified.pdf`;
  const storageBackend = await putDocument(env, signedKey, signedBytes, 'application/pdf');
  const completedAt = Date.now();

  await db.batch([
    db
      .prepare(
        `UPDATE signature_requests
            SET status = 'signed', signer_name = ?, storage_backend = ?, signed_pdf_key = ?, signed_sha256 = ?,
                certificate_sha256 = ?, signature_type = ?, signature_text = ?, signer_ip = ?, signer_user_agent = ?,
                signed_at = ?, updated_at = ?
          WHERE id = ? AND status IN ('pending', 'viewed')`,
      )
      .bind(
        signerName,
        storageBackend,
        signedKey,
        signedSha256,
        certificateSha256,
        input.signatureType,
        input.signatureType === 'typed' ? input.signatureData.trim().slice(0, 120) : null,
        input.ipAddress,
        input.userAgent.slice(0, 300),
        signedAt,
        completedAt,
        row.id,
      ),
    db
      .prepare(
        `INSERT INTO signature_audit_events (id, request_id, event_type, actor_name, actor_email, ip_address, user_agent, document_sha256, metadata_json, created_at)
         VALUES (?, ?, 'signed', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        newId(),
        row.id,
        signerName,
        row.signer_email,
        input.ipAddress,
        input.userAgent.slice(0, 300),
        signedSha256,
        JSON.stringify({ signatureType: input.signatureType }),
        signedAt,
      ),
    db
      .prepare(
        `INSERT INTO signature_audit_events (id, request_id, event_type, actor_name, actor_email, ip_address, user_agent, document_sha256, metadata_json, created_at)
         VALUES (?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        newId(),
        row.id,
        'OpenInbox E-Sign',
        row.sender_email,
        input.ipAddress,
        input.userAgent.slice(0, 300),
        signedSha256,
        JSON.stringify({ certificateSha256 }),
        completedAt,
      ),
  ]);

  // Email completed signed PDF + SHA-256 Certificate of Completion to both signer and sender.
  const signedFilename = `${row.envelope_id.toLowerCase()}-signed-certified.pdf`;
  const completedIso = new Date(signedAt).toISOString();
  const textBody = [
    `Document completed: ${row.title}`,
    '',
    `Envelope ID: ${row.envelope_id}`,
    `Signed by: ${signerName} <${row.signer_email}>`,
    `Signed at: ${completedIso}`,
    `Original PDF SHA-256: ${row.original_sha256}`,
    `Signed PDF SHA-256: ${signedSha256}`,
    `Audit Record SHA-256: ${certificateSha256}`,
    '',
    'The signed PDF with the appended Certificate of Completion & Audit Trail is attached.',
  ].join('\n');

  const res = await sendTransactionalEmail(env, {
    mailboxId: row.mailbox_id,
    from: { name: row.sender_name, address: row.sender_email },
    to: [{ name: signerName, address: row.signer_email }],
    cc: [{ name: row.sender_name, address: row.sender_email }],
    subject: `Completed: ${row.title} (${row.envelope_id})`,
    text: textBody,
    attachments: [
      {
        filename: signedFilename,
        contentType: 'application/pdf',
        content: signedBytes,
      },
    ],
  });

  return {
    envelopeId: row.envelope_id,
    status: 'signed',
    signedAt,
    originalSha256: row.original_sha256,
    signedSha256,
    certificateSha256,
    downloadUrl: `/api/public/sign/${token}/pdf`,
    emailSent: res.sent,
  };
}
