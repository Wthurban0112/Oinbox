// Hono routers for per-domain company branding:
//   - publicBrandingRoutes: unauthenticated /api/public/brand/:domain/logo (served to booking/signing pages & emails)
//   - brandingRoutes: authenticated /api/mailboxes/:id/domain-branding (scoped by mailbox membership & can_send)
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../worker/types';
import { currentUser } from '../worker/auth/middleware';
import { notFound } from '../worker/lib/errors';
import { body as parseBody, intParam } from '../worker/lib/validate';
import {
  getMailboxDomainBranding,
  getPublicDomainLogoFile,
  removeMailboxDomainLogo,
  updateMailboxDomainBranding,
} from './service';

export const domainBrandingBodySchema = z.object({
  companyName: z.string().trim().max(80).optional(),
  publicBaseUrl: z.string().trim().max(255).optional(),
  logoBase64: z.string().max(900_000).nullable().optional(),
});

export const publicBrandingRoutes = new Hono<AppBindings>();

publicBrandingRoutes.get('/brand/:domain/logo', async (c) => {
  const file = await getPublicDomainLogoFile(c.env.DB, c.req.param('domain'));
  if (!file) throw notFound('Company logo not found.');
  return new Response(file.bytes.slice().buffer, {
    status: 200,
    headers: {
      'Content-Type': file.mime,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

export const brandingRoutes = new Hono<AppBindings>();

brandingRoutes.get('/mailboxes/:id/domain-branding', async (c) => {
  return c.json(await getMailboxDomainBranding(c.env.DB, currentUser(c), intParam(c, 'id')));
});

brandingRoutes.put('/mailboxes/:id/domain-branding', async (c) => {
  const input = await parseBody(c, domainBrandingBodySchema);
  return c.json(await updateMailboxDomainBranding(c.env.DB, currentUser(c), intParam(c, 'id'), input));
});

brandingRoutes.delete('/mailboxes/:id/domain-branding/logo', async (c) => {
  return c.json(await removeMailboxDomainLogo(c.env.DB, currentUser(c), intParam(c, 'id')));
});
