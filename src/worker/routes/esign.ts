// Authenticated E-Signature & Audit Trail management routes (/api/esign/*).
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../types';
import { clientIp, currentUser } from '../auth/middleware';
import { body as parseBody, intParam } from '../lib/validate';
import {
  createSignatureRequest,
  getSignatureRequestDetail,
  getSignatureRequestPdf,
  listSignatureRequests,
  voidSignatureRequest,
} from '../services/esign';

export const esign = new Hono<AppBindings>();

const createRequestSchema = z.object({
  mailboxId: z.number().int().positive().nullable().optional(),
  threadId: z.number().int().positive().nullable().optional(),
  mode: z.enum(['nda', 'upload']),
  title: z.string().trim().max(180).optional(),
  message: z.string().max(2000).optional(),
  signerName: z.string().trim().min(1).max(120),
  signerEmail: z.string().trim().email().max(254),
  senderCompany: z.string().trim().max(120).optional(),
  counterpartyCompany: z.string().trim().max(120).optional(),
  governingLaw: z.string().trim().max(120).optional(),
  termYears: z.number().int().min(1).max(10).optional(),
  purpose: z.string().trim().max(400).optional(),
  customTerms: z.string().trim().max(2000).optional(),
  pdfBase64: z.string().max(15_000_000).optional(),
  sendEmail: z.boolean().optional(),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});

esign.get('/esign/requests', async (c) => {
  return c.json({
    requests: await listSignatureRequests(c.env, currentUser(c)),
    r2Bound: Boolean(c.env.DOCS_R2),
  });
});

esign.post('/esign/requests', async (c) => {
  const input = await parseBody(c, createRequestSchema);
  const res = await createSignatureRequest(c.env, currentUser(c), {
    ...input,
    ipAddress: clientIp(c),
    userAgent: c.req.header('user-agent') ?? '',
  });
  return c.json(res, 201);
});

esign.get('/esign/requests/:id', async (c) => {
  return c.json(await getSignatureRequestDetail(c.env, currentUser(c), intParam(c, 'id')));
});

esign.get('/esign/requests/:id/pdf', async (c) => {
  const variant = c.req.query('variant') === 'signed' ? 'signed' : 'original';
  const download = c.req.query('download') === '1';
  const { bytes, filename } = await getSignatureRequestPdf(c.env, currentUser(c), intParam(c, 'id'), variant);
  return new Response(bytes.slice().buffer, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
      'X-Frame-Options': 'SAMEORIGIN',
      'Cache-Control': 'no-store',
    },
  });
});

esign.post('/esign/requests/:id/void', async (c) => {
  await voidSignatureRequest(c.env, currentUser(c), intParam(c, 'id'), {
    ipAddress: clientIp(c),
    userAgent: c.req.header('user-agent') ?? '',
  });
  return c.json({ ok: true });
});
