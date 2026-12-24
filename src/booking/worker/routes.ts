// Hono routers for the modular Scheduling & Booking feature:
//   - bookingRoutes: authenticated /api/booking/* endpoints (strictly scoped by user_id & mailbox_id)
//   - publicBookingRoutes: unauthenticated /api/public/book/* endpoints for /book/:username/:slug and /book/cancel/:token
import { Buffer } from 'node:buffer';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../../worker/types';
import { currentUser } from '../../worker/auth/middleware';
import { badRequest } from '../../worker/lib/errors';
import { body as parseBody, intParam } from '../../worker/lib/validate';
import {
  addEventTypeAttachment,
  cancelBookingByHost,
  cancelBookingByToken,
  createEventType,
  createPublicBooking,
  createPublicBookingByDomainSlug,
  deleteEventType,
  getBookingIcsByCancelToken,
  getPublicBookingByCancelToken,
  getPublicBookingDirectory,
  getPublicEventType,
  getPublicEventTypeByDomainSlug,
  getPublicSlots,
  getPublicSlotsByDomainSlug,
  getUserAvailability,
  listEventTypes,
  listHostBookings,
  lookupCrmContactNameForUser,
  removeEventTypeAttachment,
  resendBookingInvite,
  saveUserAvailability,
  sendDirectCalendarInvite,
  sendHostBookingInvite,
  updateEventType,
} from './service';
import { activateBookingsSubdomainForUser, listBookingDomainStatuses } from './cloudflare';
import { extractBookingsSubdomain } from './subdomain';

// ── Authenticated routes (/api/booking/*) ────────────────────────────────────────────────────

export const bookingRoutes = new Hono<AppBindings>();

const intervalSchema = z.object({
  startTime: z.string().regex(/^\d{2}:\d{2}$/),
  endTime: z.string().regex(/^\d{2}:\d{2}$/),
});

const daySchema = z.object({
  dayOfWeek: z.number().int().min(0).max(6),
  startTime: z.string().regex(/^\d{2}:\d{2}$/).optional().default('09:00'),
  endTime: z.string().regex(/^\d{2}:\d{2}$/).optional().default('17:00'),
  isEnabled: z.boolean(),
  intervals: z.array(intervalSchema).max(6).optional(),
});

const availabilitySchema = z.object({
  timezone: z.string().trim().min(1).max(80),
  bufferMinutes: z.number().int().min(0).max(120).optional(),
  days: z.array(daySchema).min(1).max(7),
});

const eventTypeSchema = z.object({
  mailboxId: z.number().int().positive().optional(),
  slug: z.string().trim().max(64).optional(),
  title: z.string().trim().min(1).max(120),
  description: z.string().max(8000).optional(),
  durationMinutes: z.number().int().min(5).max(480).optional(),
  locationType: z.enum(['custom_link', 'phone', 'in_person']).optional(),
  locationValue: z.string().max(500).optional(),
  isActive: z.boolean().optional(),
  senderMode: z.enum(['user', 'company']).optional(),
  companySenderPrefix: z.string().trim().max(64).optional(),
  linkedSignatureTemplateId: z.string().trim().max(64).nullable().optional(),
  trackingScript: z.string().max(16_000).nullable().optional(),
  timezone: z.string().trim().max(80).optional(),
});

const updateEventTypeSchema = eventTypeSchema.partial();

const jsonAttachmentSchema = z.object({
  filename: z.string().trim().min(1).max(200),
  contentType: z.string().trim().max(150).optional(),
  dataBase64: z.string().min(1).max(8_000_000),
});

const recipientEntrySchema = z.union([
  z.string().trim().min(3).max(320),
  z.object({
    email: z.string().trim().email().max(254),
    name: z.string().trim().max(120).optional(),
  }),
]);

function requestCfTimezone(req: Request): string | undefined {
  const cf = (req as unknown as { cf?: { timezone?: unknown } }).cf;
  return typeof cf?.timezone === 'string' && cf.timezone.trim() ? cf.timezone.trim() : undefined;
}

bookingRoutes.get('/booking/availability', async (c) => {
  return c.json(await getUserAvailability(c.env, currentUser(c), requestCfTimezone(c.req.raw)));
});

bookingRoutes.put('/booking/availability', async (c) => {
  const input = await parseBody(c, availabilitySchema);
  return c.json(await saveUserAvailability(c.env, currentUser(c), input));
});

bookingRoutes.get('/bookings/availability', async (c) => {
  return c.json(await getUserAvailability(c.env, currentUser(c), requestCfTimezone(c.req.raw)));
});

bookingRoutes.put('/bookings/availability', async (c) => {
  const input = await parseBody(c, availabilitySchema);
  return c.json(await saveUserAvailability(c.env, currentUser(c), input));
});

bookingRoutes.get('/booking/domains', async (c) => {
  return c.json({ domains: await listBookingDomainStatuses(c.env, currentUser(c)) });
});

bookingRoutes.post('/booking/domains/:domainId/activate-subdomain', async (c) => {
  return c.json(await activateBookingsSubdomainForUser(c.env, currentUser(c), intParam(c, 'domainId')));
});

bookingRoutes.get('/booking/contact-lookup', async (c) => {
  const email = (c.req.query('email') ?? '').trim();
  if (!email) return c.json({ email: '', fullName: null });
  const fullName = await lookupCrmContactNameForUser(c.env.DB, currentUser(c).id, email);
  return c.json({ email: email.toLowerCase(), fullName });
});

bookingRoutes.get('/booking/event-types', async (c) => {
  return c.json({ eventTypes: await listEventTypes(c.env, currentUser(c)) });
});

bookingRoutes.post('/booking/event-types', async (c) => {
  const input = await parseBody(c, eventTypeSchema);
  const timezone = input.timezone || requestCfTimezone(c.req.raw);
  return c.json(await createEventType(c.env, currentUser(c), { ...input, timezone }), 201);
});

bookingRoutes.patch('/booking/event-types/:id', async (c) => {
  const input = await parseBody(c, updateEventTypeSchema);
  return c.json(await updateEventType(c.env, currentUser(c), intParam(c, 'id'), input));
});

bookingRoutes.delete('/booking/event-types/:id', async (c) => {
  await deleteEventType(c.env, currentUser(c), intParam(c, 'id'));
  return c.json({ ok: true });
});

bookingRoutes.post('/booking/event-types/:id/attachments', async (c) => {
  const user = currentUser(c);
  const eventTypeId = intParam(c, 'id');
  const ct = (c.req.header('content-type') ?? '').toLowerCase();

  if (ct.includes('multipart/form-data')) {
    const form = await c.req.formData();
    const entry = form.get('file');
    if (!entry || typeof entry === 'string') {
      throw badRequest('Missing uploaded file.');
    }
    const bytes = new Uint8Array(await entry.arrayBuffer());
    const updated = await addEventTypeAttachment(c.env, user, eventTypeId, {
      filename: entry.name || 'attachment.pdf',
      contentType: entry.type || '',
      bytes,
    });
    return c.json(updated, 201);
  }

  const input = await parseBody(c, jsonAttachmentSchema);
  const cleanedB64 = input.dataBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  const bytes = new Uint8Array(Buffer.from(cleanedB64, 'base64'));
  const updated = await addEventTypeAttachment(c.env, user, eventTypeId, {
    filename: input.filename,
    contentType: input.contentType ?? '',
    bytes,
  });
  return c.json(updated, 201);
});

bookingRoutes.delete('/booking/event-types/:id/attachments/:attachmentId', async (c) => {
  const updated = await removeEventTypeAttachment(c.env, currentUser(c), intParam(c, 'id'), c.req.param('attachmentId'));
  return c.json(updated);
});

bookingRoutes.get('/booking/bookings', async (c) => {
  const rawScope = c.req.query('scope');
  const scope = rawScope === 'past' || rawScope === 'all' ? rawScope : 'upcoming';
  return c.json({ bookings: await listHostBookings(c.env, currentUser(c), { scope }) });
});

const sendInviteSchema = z.object({
  eventTypeId: z.number().int().positive(),
  mode: z.enum(['send_link', 'book_now']),
  recipients: z.array(recipientEntrySchema).min(1).max(20),
  subject: z.string().max(160).optional(),
  message: z.string().max(2000).optional(),
  startIso: z.string().min(10).max(64).optional(),
  guestTimezone: z.string().trim().max(80).optional(),
  guestNotes: z.string().max(2000).optional(),
  senderMode: z.enum(['user', 'company']).optional(),
  companySenderPrefix: z.string().trim().max(64).optional(),
  saveNewContacts: z.boolean().optional(),
});

bookingRoutes.post('/booking/send-invite', async (c) => {
  const input = await parseBody(c, sendInviteSchema);
  const res = await sendHostBookingInvite(c.env, currentUser(c), {
    ...input,
    originUrl: new URL(c.req.url).origin,
  });
  return c.json(res, input.mode === 'book_now' ? 201 : 200);
});

const directInviteSchema = z.object({
  mailboxId: z.number().int().positive().nullable().optional(),
  eventTypeId: z.number().int().positive().nullable().optional(),
  title: z.string().trim().min(1).max(160),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  startTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  startIso: z.string().min(10).max(64).optional(),
  timezone: z.string().trim().max(80).optional(),
  durationMinutes: z.number().int().min(5).max(480),
  location: z.string().max(500).optional(),
  recipients: z.array(recipientEntrySchema).min(1).max(20),
  notes: z.string().max(2000).optional(),
  senderMode: z.enum(['user', 'company']).optional(),
  companySenderPrefix: z.string().trim().max(64).optional(),
  saveNewContacts: z.boolean().optional(),
});

bookingRoutes.post('/bookings/direct-invite', async (c) => {
  const input = await parseBody(c, directInviteSchema);
  const res = await sendDirectCalendarInvite(c.env, currentUser(c), {
    ...input,
    originUrl: new URL(c.req.url).origin,
  });
  return c.json(res, 201);
});

bookingRoutes.post('/booking/direct-invite', async (c) => {
  const input = await parseBody(c, directInviteSchema);
  const res = await sendDirectCalendarInvite(c.env, currentUser(c), {
    ...input,
    originUrl: new URL(c.req.url).origin,
  });
  return c.json(res, 201);
});

bookingRoutes.post('/bookings/invites/:id/resend', async (c) => {
  const id = (c.req.param('id') ?? '').trim();
  if (!id) throw badRequest('Missing invite ID.');
  return c.json(await resendBookingInvite(c.env, currentUser(c), id, new URL(c.req.url).origin));
});

bookingRoutes.post('/booking/invites/:id/resend', async (c) => {
  const id = (c.req.param('id') ?? '').trim();
  if (!id) throw badRequest('Missing invite ID.');
  return c.json(await resendBookingInvite(c.env, currentUser(c), id, new URL(c.req.url).origin));
});

bookingRoutes.post('/booking/bookings/:id/cancel', async (c) => {
  const input = (await c.req.json().catch(() => ({}))) as { reason?: string };
  await cancelBookingByHost(
    c.env,
    currentUser(c),
    intParam(c, 'id'),
    typeof input?.reason === 'string' ? input.reason : undefined,
    new URL(c.req.url).origin,
  );
  return c.json({ ok: true });
});

// ── Public routes (mounted under /api/public) ────────────────────────────────────────────────

export const publicBookingRoutes = new Hono<AppBindings>();

const createBookingSchema = z.object({
  startIso: z.string().min(10).max(64),
  guestName: z.string().trim().min(1).max(120),
  guestEmail: z.string().trim().email().max(254),
  guestTimezone: z.string().trim().max(80).optional(),
  guestNotes: z.string().max(2000).optional(),
  additionalGuests: z.array(recipientEntrySchema).max(10).optional(),
});

publicBookingRoutes.get('/book/portal', async (c) => {
  const hostDomain = extractBookingsSubdomain(new URL(c.req.url).hostname);
  const domain = (c.req.query('domain') ?? '').trim().toLowerCase() || hostDomain;
  if (!domain) throw badRequest('Missing domain for booking portal.');
  return c.json(await getPublicBookingDirectory(c.env, domain));
});

publicBookingRoutes.get('/book/domain/:domain/:slug', async (c) => {
  return c.json(await getPublicEventTypeByDomainSlug(c.env, c.req.param('domain'), c.req.param('slug'), c.req.query('username') ?? undefined));
});

publicBookingRoutes.get('/book/domain/:domain/:slug/slots', async (c) => {
  const from = c.req.query('from') ?? '';
  const to = c.req.query('to') ?? '';
  if (!from || !to) throw badRequest('Query parameters "from" and "to" (YYYY-MM-DD) are required.');
  const slots = await getPublicSlotsByDomainSlug(
    c.env,
    c.req.param('domain'),
    c.req.param('slug'),
    from,
    to,
    c.req.query('username') ?? undefined,
  );
  return c.json({ slots });
});

publicBookingRoutes.post('/book/domain/:domain/:slug', async (c) => {
  const input = await parseBody(c, createBookingSchema);
  const booking = await createPublicBookingByDomainSlug(
    c.env,
    c.req.param('domain'),
    c.req.param('slug'),
    { ...input, originUrl: new URL(c.req.url).origin },
    c.req.query('username') ?? undefined,
  );
  return c.json(booking, 201);
});

publicBookingRoutes.get('/book/ics/:token', async (c) => {
  const { filename, ics } = await getBookingIcsByCancelToken(c.env, c.req.param('token'));
  return new Response(ics, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
});

publicBookingRoutes.get('/book/cancel/:token', async (c) => {
  return c.json(await getPublicBookingByCancelToken(c.env, c.req.param('token')));
});

publicBookingRoutes.post('/book/cancel/:token', async (c) => {
  const input = (await c.req.json().catch(() => ({}))) as { reason?: string };
  await cancelBookingByToken(
    c.env,
    c.req.param('token'),
    typeof input?.reason === 'string' ? input.reason : undefined,
    new URL(c.req.url).origin,
  );
  return c.json({ ok: true });
});

publicBookingRoutes.get('/book/:username/:slug', async (c) => {
  return c.json(await getPublicEventType(c.env, c.req.param('username'), c.req.param('slug')));
});

publicBookingRoutes.get('/book/:username/:slug/slots', async (c) => {
  const from = c.req.query('from') ?? '';
  const to = c.req.query('to') ?? '';
  if (!from || !to) throw badRequest('Query parameters "from" and "to" (YYYY-MM-DD) are required.');
  const slots = await getPublicSlots(c.env, c.req.param('username'), c.req.param('slug'), from, to);
  return c.json({ slots });
});

publicBookingRoutes.post('/book/:username/:slug', async (c) => {
  const input = await parseBody(c, createBookingSchema);
  const booking = await createPublicBooking(c.env, c.req.param('username'), c.req.param('slug'), {
    ...input,
    originUrl: new URL(c.req.url).origin,
  });
  return c.json(booking, 201);
});
