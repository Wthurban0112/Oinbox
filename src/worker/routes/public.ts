// Unauthenticated public API endpoints:
//   - /api/public/book/*  (modular booking router from src/booking/worker/routes.ts)
//   - /api/public/sign/*  (e-signature viewing & signing endpoints)
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../types';
import { clientIp } from '../auth/middleware';
import { body as parseBody } from '../lib/validate';
import { publicBookingRoutes } from '../../booking/worker/routes';
import {
  completePublicSignature,
  getPublicSigningEnvelope,
  getPublicSigningPdf,
} from '../services/esign';

export const publicRoutes = new Hono<AppBindings>();

// Mount modular public booking endpoints (/api/public/book/*)
publicRoutes.route('/', publicBookingRoutes);

// ── Public E-Signature (/api/public/sign/*) ──────────────────────────────────────────────────

publicRoutes.get('/sign/:token', async (c) => {
  const view = await getPublicSigningEnvelope(c.env, c.req.param('token'), {
    ipAddress: clientIp(c),
    userAgent: c.req.header('user-agent') ?? '',
  });
  return c.json(view);
});

publicRoutes.get('/sign/:token/pdf', async (c) => {
  const { bytes, filename } = await getPublicSigningPdf(c.env, c.req.param('token'));
  const download = c.req.query('download') === '1';
  const body = bytes.slice().buffer;
  return new Response(body, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
      'X-Frame-Options': 'SAMEORIGIN',
      'Cache-Control': 'no-store',
    },
  });
});

const signSchema = z.object({
  signerName: z.string().trim().min(1).max(120),
  signatureType: z.enum(['drawn', 'typed']),
  signatureData: z.string().min(1).max(500_000),
  consentAccepted: z.boolean(),
});

publicRoutes.post('/sign/:token', async (c) => {
  const body = await parseBody(c, signSchema);
  const result = await completePublicSignature(c.env, c.req.param('token'), {
    ...body,
    ipAddress: clientIp(c),
    userAgent: c.req.header('user-agent') ?? '',
  });
  return c.json(result);
});
