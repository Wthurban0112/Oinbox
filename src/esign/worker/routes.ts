// Hono routers for the modular DocuSeal-style Contracts & E-Sign feature:
//   - esignRoutes: authenticated /api/esign/* endpoints (strictly scoped by user_id & mailbox_id)
//   - publicEsignRoutes: unauthenticated /api/public/sign/* endpoints for /sign/:signing_token
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../../worker/types';
import { clientIp, currentUser } from '../../worker/auth/middleware';
import { body as parseBody, intParam } from '../../worker/lib/validate';
import {
  completePublicSigning,
  createRequest,
  createTemplate,
  declinePublicSigning,
  deleteRequest,
  deleteTemplate,
  getPublicSigningPdf,
  getPublicSigningRequest,
  getRequest,
  getRequestPdf,
  getTemplatePdf,
  listRequests,
  listTemplates,
  resendRequestEmail,
  updateTemplate,
  useStarterTemplate,
} from './service';

const fieldSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.enum(['signature', 'initials', 'date', 'text']),
  role: z.enum(['recipient', 'sender']).optional(),
  page: z.number().int().min(1).max(500),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0.02).max(1),
  height: z.number().min(0.01).max(1),
  label: z.string().max(80),
  required: z.boolean(),
});

// ── Authenticated routes (/api/esign/*) ──────────────────────────────────────────────────────

export const esignRoutes = new Hono<AppBindings>();

const createTemplateSchema = z.object({
  mailboxId: z.number().int().positive().nullable().optional(),
  title: z.string().trim().min(1).max(160),
  description: z.string().max(2000).optional(),
  mode: z.enum(['upload', 'starter_nda', 'starter_poa']),
  pdfBase64: z.string().max(22_000_000).optional(),
  fields: z.array(fieldSchema).max(100).optional(),
  governingLaw: z.string().max(120).optional(),
  postSignAttachmentBase64: z.string().max(22_000_000).optional(),
  postSignAttachmentName: z.string().trim().max(160).optional(),
  postSignAttachmentContentType: z.string().trim().max(120).optional(),
  postSignDeliveryMode: z.enum(['separate_attachment', 'merge_into_pdf']).optional(),
  postSignBookingUrl: z.string().trim().max(500).nullable().optional(),
  postSignMessage: z.string().max(2000).optional(),
});

const useStarterSchema = z.object({
  kind: z.enum(['starter_nda', 'starter_poa']),
  mailboxId: z.number().int().positive().nullable().optional(),
  governingLaw: z.string().max(120).optional(),
});

const updateTemplateSchema = z.object({
  mailboxId: z.number().int().positive().optional(),
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(2000).optional(),
  fields: z.array(fieldSchema).max(100).optional(),
  postSignAttachmentBase64: z.string().max(22_000_000).optional(),
  postSignAttachmentName: z.string().trim().max(160).optional(),
  postSignAttachmentContentType: z.string().trim().max(120).optional(),
  removePostSignAttachment: z.boolean().optional(),
  postSignDeliveryMode: z.enum(['separate_attachment', 'merge_into_pdf']).optional(),
  postSignBookingUrl: z.string().trim().max(500).nullable().optional(),
  postSignMessage: z.string().max(2000).optional(),
});

const createRequestSchema = z.object({
  templateId: z.number().int().positive(),
  mailboxId: z.number().int().positive().nullable().optional(),
  signerName: z.string().trim().min(1).max(120),
  signerEmail: z.string().trim().email().max(254),
  countersignerName: z.string().trim().max(120).nullable().optional(),
  countersignerEmail: z.string().trim().email().max(254).or(z.literal('')).nullable().optional(),
  signingOrder: z.enum(['recipient_first', 'sender_first']).optional(),
  sendEmail: z.boolean().optional(),
  message: z.string().max(2000).optional(),
  bccEmails: z.string().max(1000).nullable().optional(),
});

esignRoutes.get('/esign/templates', async (c) => {
  return c.json({
    templates: await listTemplates(c.env, currentUser(c)),
    r2Bound: Boolean(c.env.DOCS_BUCKET),
  });
});

esignRoutes.post('/esign/templates', async (c) => {
  const input = await parseBody(c, createTemplateSchema);
  return c.json(await createTemplate(c.env, currentUser(c), input), 201);
});

esignRoutes.post('/esign/templates/starter', async (c) => {
  const input = await parseBody(c, useStarterSchema);
  const res = await useStarterTemplate(c.env, currentUser(c), input);
  return c.json(res, res.created ? 201 : 200);
});

esignRoutes.patch('/esign/templates/:id', async (c) => {
  const input = await parseBody(c, updateTemplateSchema);
  return c.json(await updateTemplate(c.env, currentUser(c), intParam(c, 'id'), input));
});

esignRoutes.delete('/esign/templates/:id', async (c) => {
  await deleteTemplate(c.env, currentUser(c), intParam(c, 'id'));
  return c.json({ ok: true });
});

esignRoutes.get('/esign/templates/:id/pdf', async (c) => {
  const { bytes, filename } = await getTemplatePdf(c.env, currentUser(c), intParam(c, 'id'));
  const download = c.req.query('download') === '1';
  return new Response(bytes.slice().buffer, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
      'X-Frame-Options': 'SAMEORIGIN',
      'Cache-Control': 'no-store',
    },
  });
});

esignRoutes.get('/esign/requests', async (c) => {
  return c.json({
    requests: await listRequests(c.env, currentUser(c)),
    r2Bound: Boolean(c.env.DOCS_BUCKET),
  });
});

esignRoutes.post('/esign/requests', async (c) => {
  const input = await parseBody(c, createRequestSchema);
  const res = await createRequest(c.env, currentUser(c), {
    ...input,
    ipAddress: clientIp(c),
    userAgent: c.req.header('user-agent') ?? '',
    originUrl: new URL(c.req.url).origin,
  });
  return c.json(res, 201);
});

esignRoutes.get('/esign/requests/:id', async (c) => {
  return c.json(await getRequest(c.env, currentUser(c), intParam(c, 'id')));
});

esignRoutes.delete('/esign/requests/:id', async (c) => {
  await deleteRequest(c.env, currentUser(c), intParam(c, 'id'));
  return c.json({ ok: true });
});

esignRoutes.post('/esign/requests/:id/resend', async (c) => {
  return c.json(
    await resendRequestEmail(c.env, currentUser(c), intParam(c, 'id'), {
      ipAddress: clientIp(c),
      userAgent: c.req.header('user-agent') ?? '',
      originUrl: new URL(c.req.url).origin,
    }),
  );
});

esignRoutes.get('/esign/requests/:id/pdf', async (c) => {
  const variant = c.req.query('variant') === 'signed' ? 'signed' : 'original';
  const download = c.req.query('download') === '1';
  const { bytes, filename } = await getRequestPdf(c.env, currentUser(c), intParam(c, 'id'), variant);
  return new Response(bytes.slice().buffer, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
      'X-Frame-Options': 'SAMEORIGIN',
      'Cache-Control': 'no-store',
    },
  });
});

// REST aliases under /api/documents/* for starter templates and deleting contracts/templates.
esignRoutes.post('/documents/templates/starter', async (c) => {
  const input = await parseBody(c, useStarterSchema);
  const res = await useStarterTemplate(c.env, currentUser(c), input);
  return c.json(res, res.created ? 201 : 200);
});

esignRoutes.delete('/documents/templates/:id', async (c) => {
  await deleteTemplate(c.env, currentUser(c), intParam(c, 'id'));
  return c.json({ ok: true });
});

esignRoutes.delete('/documents/:id', async (c) => {
  await deleteRequest(c.env, currentUser(c), intParam(c, 'id'));
  return c.json({ ok: true });
});

// ── Public Signing Portal routes (mounted under /api/public) ─────────────────────────────────

export const publicEsignRoutes = new Hono<AppBindings>();

publicEsignRoutes.get('/sign/:token', async (c) => {
  return c.json(
    await getPublicSigningRequest(c.env, c.req.param('token'), {
      ipAddress: clientIp(c),
      userAgent: c.req.header('user-agent') ?? '',
    }),
  );
});

publicEsignRoutes.get('/sign/:token/pdf', async (c) => {
  const { bytes, filename } = await getPublicSigningPdf(c.env, c.req.param('token'));
  const download = c.req.query('download') === '1';
  return new Response(bytes.slice().buffer, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
      'X-Frame-Options': 'SAMEORIGIN',
      'Cache-Control': 'no-store',
    },
  });
});

const submitSignSchema = z.object({
  signerName: z.string().trim().min(1).max(120).optional(),
  submissions: z
    .array(
      z.object({
        fieldId: z.string().min(1).max(64),
        mode: z.enum(['drawn', 'typed']).optional(),
        value: z.string().max(600_000),
      }),
    )
    .max(100),
  consentAccepted: z.boolean(),
});

publicEsignRoutes.post('/sign/:token', async (c) => {
  const input = await parseBody(c, submitSignSchema);
  return c.json(
    await completePublicSigning(c.env, c.req.param('token'), {
      ...input,
      ipAddress: clientIp(c),
      userAgent: c.req.header('user-agent') ?? '',
      originUrl: new URL(c.req.url).origin,
    }),
  );
});

publicEsignRoutes.post('/sign/:token/decline', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
  await declinePublicSigning(c.env, c.req.param('token'), {
    reason: typeof body?.reason === 'string' ? body.reason : undefined,
    ipAddress: clientIp(c),
    userAgent: c.req.header('user-agent') ?? '',
  });
  return c.json({ ok: true });
});
