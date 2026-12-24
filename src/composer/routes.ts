// Authenticated Hono router for Composer Quick-Insert (/api/composer/quick-insert/*).
// Mounted behind requireUser in src/worker/app.ts.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../worker/types';
import { clientIp, currentUser } from '../worker/auth/middleware';
import { body as parseBody } from '../worker/lib/validate';
import { badRequest } from '../worker/lib/errors';
import {
  createQuickInsertSignatureLink,
  getQuickInsertCatalog,
  logQuickInsertBookingLink,
} from './service';

export const composerRoutes = new Hono<AppBindings>();

const logBookingSchema = z.object({
  mailboxId: z.number().int().positive(),
  eventTypeId: z.number().int().positive(),
  recipients: z
    .array(
      z.object({
        email: z.string().trim().min(3).max(254),
        name: z.string().trim().max(120).optional(),
      }),
    )
    .max(20)
    .optional(),
});

const createSignatureLinkSchema = z.object({
  mailboxId: z.number().int().positive(),
  templateId: z.number().int().positive().nullable().optional(),
  starterKind: z.enum(['starter_nda', 'starter_poa']).nullable().optional(),
  signerName: z.string().trim().max(120).optional(),
  signerEmail: z.string().trim().email().max(254),
});

composerRoutes.get('/composer/quick-insert', async (c) => {
  const rawMailboxId = c.req.query('mailboxId');
  let mailboxId: number | null = null;
  if (rawMailboxId !== undefined && rawMailboxId !== '') {
    const parsed = Number(rawMailboxId);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw badRequest('Invalid mailboxId parameter.');
    }
    mailboxId = parsed;
  }
  return c.json(await getQuickInsertCatalog(c.env, currentUser(c), mailboxId));
});

composerRoutes.post('/composer/quick-insert/booking-link', async (c) => {
  const input = await parseBody(c, logBookingSchema);
  return c.json(await logQuickInsertBookingLink(c.env, currentUser(c), input));
});

composerRoutes.post('/composer/quick-insert/signature-link', async (c) => {
  const input = await parseBody(c, createSignatureLinkSchema);
  const res = await createQuickInsertSignatureLink(c.env, currentUser(c), {
    ...input,
    ipAddress: clientIp(c),
    userAgent: c.req.header('user-agent') ?? '',
    originUrl: new URL(c.req.url).origin,
  });
  return c.json(res, 201);
});
