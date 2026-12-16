// Authenticated Hono router for OpenInbox's Auto-Enriched CRM Contact Sidebar.
// Mounted behind requireUser in src/worker/app.ts; every query is strictly isolated by user_id.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../worker/types';
import { currentUser } from '../worker/auth/middleware';
import { body } from '../worker/lib/validate';
import { badRequest } from '../worker/lib/errors';
import { getCrmContactProfile, listCrmContacts, upsertCrmContact } from './service';

const upsertContactSchema = z.object({
  email: z.string().trim().email().max(254),
  fullName: z.string().max(120).nullable().optional(),
  company: z.string().max(120).nullable().optional(),
  phone: z.string().max(60).nullable().optional(),
  tags: z.union([z.array(z.string().max(40)).max(20), z.string().max(500)]).nullable().optional(),
  privateNotes: z.string().max(8000).nullable().optional(),
});

export const crmRoutes = new Hono<AppBindings>();

crmRoutes.get('/crm/contacts', async (c) => {
  const user = currentUser(c);
  const query = (c.req.query('q') ?? '').trim();
  const rawLimit = Number(c.req.query('limit') ?? 25);
  const limit = Number.isFinite(rawLimit) ? rawLimit : 25;
  const contacts = await listCrmContacts(c.env.DB, user, { query, limit });
  return c.json({ contacts });
});

crmRoutes.get('/crm/contact', async (c) => {
  const user = currentUser(c);
  const email = (c.req.query('email') ?? '').trim();
  if (!email) throw badRequest('Missing email query parameter.');
  const fallbackName = (c.req.query('name') ?? '').trim() || undefined;
  const profile = await getCrmContactProfile(c.env.DB, user, email, fallbackName);
  return c.json(profile);
});

crmRoutes.put('/crm/contact', async (c) => {
  const user = currentUser(c);
  const input = await body(c, upsertContactSchema);
  const contact = await upsertCrmContact(c.env.DB, user, input);
  return c.json({ contact });
});
