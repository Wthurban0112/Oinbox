// Authenticated scheduling management routes (/api/scheduling/*).
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../types';
import { currentUser } from '../auth/middleware';
import { body as parseBody, intParam } from '../lib/validate';
import {
  cancelBookingByHost,
  createBookingType,
  deleteBookingType,
  listBookingTypes,
  listHostBookings,
  setAvailabilityOverride,
  updateBookingType,
} from '../services/scheduling';

export const scheduling = new Hono<AppBindings>();

const ruleSchema = z.object({
  dayOfWeek: z.number().int().min(0).max(6),
  startMin: z.number().int().min(0).max(1439),
  endMin: z.number().int().min(1).max(1440),
});

const createTypeSchema = z.object({
  mailboxId: z.number().int().positive().optional(),
  slug: z.string().trim().max(64).optional(),
  title: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional(),
  durationMin: z.number().int().min(5).max(480).optional(),
  bufferBeforeMin: z.number().int().min(0).max(240).optional(),
  bufferAfterMin: z.number().int().min(0).max(240).optional(),
  minNoticeMin: z.number().int().min(0).max(43200).optional(),
  maxDaysAhead: z.number().int().min(1).max(365).optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  location: z.string().max(500).optional(),
  rules: z.array(ruleSchema).max(42).optional(),
});

const updateTypeSchema = createTypeSchema.partial().extend({
  active: z.boolean().optional(),
});

const overrideSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  isUnavailable: z.boolean().optional(),
  startMin: z.number().int().min(0).max(1439).nullable().optional(),
  endMin: z.number().int().min(1).max(1440).nullable().optional(),
  remove: z.boolean().optional(),
});

scheduling.get('/scheduling/types', async (c) => {
  return c.json({ types: await listBookingTypes(c.env, currentUser(c)) });
});

scheduling.post('/scheduling/types', async (c) => {
  const input = await parseBody(c, createTypeSchema);
  return c.json(await createBookingType(c.env, currentUser(c), input), 201);
});

scheduling.patch('/scheduling/types/:id', async (c) => {
  const input = await parseBody(c, updateTypeSchema);
  return c.json(await updateBookingType(c.env, currentUser(c), intParam(c, 'id'), input));
});

scheduling.delete('/scheduling/types/:id', async (c) => {
  await deleteBookingType(c.env, currentUser(c), intParam(c, 'id'));
  return c.json({ ok: true });
});

scheduling.put('/scheduling/types/:id/overrides', async (c) => {
  const input = await parseBody(c, overrideSchema);
  await setAvailabilityOverride(c.env, currentUser(c), intParam(c, 'id'), input);
  return c.json({ ok: true });
});

scheduling.get('/scheduling/bookings', async (c) => {
  const rawScope = c.req.query('scope');
  const scope = rawScope === 'past' || rawScope === 'all' ? rawScope : 'upcoming';
  return c.json({ bookings: await listHostBookings(c.env, currentUser(c), { scope }) });
});

scheduling.post('/scheduling/bookings/:id/cancel', async (c) => {
  const input = await c.req.json().catch(() => ({})) as { reason?: string };
  await cancelBookingByHost(c.env, currentUser(c), intParam(c, 'id'), typeof input?.reason === 'string' ? input.reason : undefined);
  return c.json({ ok: true });
});
