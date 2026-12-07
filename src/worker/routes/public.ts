// Unauthenticated public API endpoints for Scheduling (/book/:slug) and E-Signatures (/sign/:token).
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../types';
import { clientIp } from '../auth/middleware';
import { badRequest } from '../lib/errors';
import { body as parseBody } from '../lib/validate';
import {
  cancelBookingByToken,
  createPublicBooking,
  getBookingIcsByToken,
  getPublicAvailableSlots,
  getPublicBookingType,
} from '../services/scheduling';
import {
  completePublicSignature,
  getPublicSigningEnvelope,
  getPublicSigningPdf,
} from '../services/esign';

export const publicRoutes = new Hono<AppBindings>();

// ── Public Scheduling (/api/public/book/*) ───────────────────────────────────────────────────

publicRoutes.get('/book/ics/:token', async (c) => {
  const { filename, ics } = await getBookingIcsByToken(c.env, c.req.param('token'));
  return new Response(ics, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
});

publicRoutes.post('/book/cancel/:token', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { reason?: string };
  await cancelBookingByToken(c.env, c.req.param('token'), typeof body?.reason === 'string' ? body.reason : undefined);
  return c.json({ ok: true });
});

publicRoutes.get('/book/:slug', async (c) => {
  return c.json(await getPublicBookingType(c.env, c.req.param('slug')));
});

publicRoutes.get('/book/:slug/slots', async (c) => {
  const from = c.req.query('from') ?? '';
  const to = c.req.query('to') ?? '';
  if (!from || !to) throw badRequest('Query parameters "from" and "to" (YYYY-MM-DD) are required.');
  const slots = await getPublicAvailableSlots(c.env, c.req.param('slug'), from, to);
  return c.json({ slots });
});

const createBookingSchema = z.object({
  startIso: z.string().min(10).max(64),
  guestName: z.string().trim().min(1).max(120),
  guestEmail: z.string().trim().email().max(254),
  guestTimezone: z.string().trim().max(80).optional(),
  notes: z.string().max(2000).optional(),
});

publicRoutes.post('/book/:slug', async (c) => {
  const body = await parseBody(c, createBookingSchema);
  const booking = await createPublicBooking(c.env, c.req.param('slug'), body);
  return c.json(booking, 201);
});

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
