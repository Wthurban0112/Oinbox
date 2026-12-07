// Hono routers for the modular Scheduling & Booking feature:
//   - bookingRoutes: authenticated /api/booking/* endpoints (strictly scoped by user_id & mailbox_id)
//   - publicBookingRoutes: unauthenticated /api/public/book/* endpoints for /book/:username/:slug and /book/cancel/:token
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../../worker/types';
import { currentUser } from '../../worker/auth/middleware';
import { badRequest } from '../../worker/lib/errors';
import { body as parseBody, intParam } from '../../worker/lib/validate';
import {
  cancelBookingByHost,
  cancelBookingByToken,
  createEventType,
  createPublicBooking,
  deleteEventType,
  getBookingIcsByCancelToken,
  getPublicBookingByCancelToken,
  getPublicEventType,
  getPublicSlots,
  getUserAvailability,
  listEventTypes,
  listHostBookings,
  saveUserAvailability,
  updateEventType,
} from './service';

// ── Authenticated routes (/api/booking/*) ────────────────────────────────────────────────────

export const bookingRoutes = new Hono<AppBindings>();

const daySchema = z.object({
  dayOfWeek: z.number().int().min(0).max(6),
  startTime: z.string().regex(/^\d{2}:\d{2}$/),
  endTime: z.string().regex(/^\d{2}:\d{2}$/),
  isEnabled: z.boolean(),
});

const availabilitySchema = z.object({
  timezone: z.string().trim().min(1).max(80),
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
});

const updateEventTypeSchema = eventTypeSchema.partial();

bookingRoutes.get('/booking/availability', async (c) => {
  return c.json(await getUserAvailability(c.env, currentUser(c)));
});

bookingRoutes.put('/booking/availability', async (c) => {
  const input = await parseBody(c, availabilitySchema);
  return c.json(await saveUserAvailability(c.env, currentUser(c), input));
});

bookingRoutes.get('/booking/event-types', async (c) => {
  return c.json({ eventTypes: await listEventTypes(c.env, currentUser(c)) });
});

bookingRoutes.post('/booking/event-types', async (c) => {
  const input = await parseBody(c, eventTypeSchema);
  return c.json(await createEventType(c.env, currentUser(c), input), 201);
});

bookingRoutes.patch('/booking/event-types/:id', async (c) => {
  const input = await parseBody(c, updateEventTypeSchema);
  return c.json(await updateEventType(c.env, currentUser(c), intParam(c, 'id'), input));
});

bookingRoutes.delete('/booking/event-types/:id', async (c) => {
  await deleteEventType(c.env, currentUser(c), intParam(c, 'id'));
  return c.json({ ok: true });
});

bookingRoutes.get('/booking/bookings', async (c) => {
  const rawScope = c.req.query('scope');
  const scope = rawScope === 'past' || rawScope === 'all' ? rawScope : 'upcoming';
  return c.json({ bookings: await listHostBookings(c.env, currentUser(c), { scope }) });
});

bookingRoutes.post('/booking/bookings/:id/cancel', async (c) => {
  const input = (await c.req.json().catch(() => ({}))) as { reason?: string };
  await cancelBookingByHost(c.env, currentUser(c), intParam(c, 'id'), typeof input?.reason === 'string' ? input.reason : undefined);
  return c.json({ ok: true });
});

// ── Public routes (mounted under /api/public) ────────────────────────────────────────────────

export const publicBookingRoutes = new Hono<AppBindings>();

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
  await cancelBookingByToken(c.env, c.req.param('token'), typeof input?.reason === 'string' ? input.reason : undefined);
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

const createBookingSchema = z.object({
  startIso: z.string().min(10).max(64),
  guestName: z.string().trim().min(1).max(120),
  guestEmail: z.string().trim().email().max(254),
  guestTimezone: z.string().trim().max(80).optional(),
  guestNotes: z.string().max(2000).optional(),
});

publicBookingRoutes.post('/book/:username/:slug', async (c) => {
  const input = await parseBody(c, createBookingSchema);
  const booking = await createPublicBooking(c.env, c.req.param('username'), c.req.param('slug'), input);
  return c.json(booking, 201);
});
