import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { Client, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { ensureBookingTables } from '../../src/booking/worker/schema';

const fakes = useFakeApis();

async function createMember(admin: Client, email: string) {
  await admin.post('/api/admin/users', {
    email,
    name: 'Bob Member',
    role: 'member',
    password: 'bob temporary password',
  });
  const member = new Client();
  await member.init();
  await member.post('/api/auth/login', { email, password: 'bob temporary password' });
  await member.post('/api/account/password', { current: 'bob temporary password', next: 'bob permanent password 123' });
  return member;
}

function nextMondayDate(): string {
  const dt = new Date(Date.now() + 3 * 86_400_000);
  while (dt.getUTCDay() !== 1) {
    dt.setUTCDate(dt.getUTCDate() + 1);
  }
  return dt.toISOString().slice(0, 10);
}

beforeEach(() => {
  fakes.reset();
});

describe('Weekly Availability Hours, Split Shifts, Buffers & Timezone Slot Enforcement', () => {
  it('validates & persists split-shift intervals, IANA timezone, and bufferMinutes via PUT /api/bookings/availability, enforces them in public slots & bookings, and isolates users', async () => {
    const admin = new Client();
    await setupInstance(admin);
    const [box] = await admin.get('/api/mailboxes');
    await ensureBookingTables(env.DB);

    const bob = await createMember(admin, 'bob@example.com');
    const anon = new Client();
    await anon.init();

    // Unauthenticated rejected with 401
    expect(
      await anon.status('PUT', '/api/bookings/availability', {
        timezone: 'America/New_York',
        bufferMinutes: 15,
        days: [{ dayOfWeek: 1, startTime: '09:00', endTime: '17:00', isEnabled: true }],
      }),
    ).toBe(401);

    // Validation: end time must be strictly after start time
    expect(
      await admin.status('PUT', '/api/bookings/availability', {
        timezone: 'America/New_York',
        bufferMinutes: 15,
        days: [
          {
            dayOfWeek: 1,
            isEnabled: true,
            intervals: [{ startTime: '14:00', endTime: '14:00' }],
          },
        ],
      }),
    ).toBe(400);

    // Validation: overlapping intervals on the same day are rejected
    expect(
      await admin.status('PUT', '/api/bookings/availability', {
        timezone: 'America/New_York',
        bufferMinutes: 15,
        days: [
          {
            dayOfWeek: 1,
            isEnabled: true,
            intervals: [
              { startTime: '09:00', endTime: '12:30' },
              { startTime: '12:00', endTime: '17:00' },
            ],
          },
        ],
      }),
    ).toBe(400);

    // Save split-shift schedule (09:00–12:00 & 13:00–17:00) in America/New_York with 15-min buffer
    const saved = await admin.put('/api/bookings/availability', {
      timezone: 'America/New_York',
      bufferMinutes: 15,
      days: [0, 1, 2, 3, 4, 5, 6].map((dow) => ({
        dayOfWeek: dow,
        isEnabled: dow >= 1 && dow <= 5,
        intervals:
          dow >= 1 && dow <= 5
            ? [
                { startTime: '13:00', endTime: '17:00' }, // intentionally unsorted to test server sorting
                { startTime: '09:00', endTime: '12:00' },
              ]
            : [{ startTime: '09:00', endTime: '17:00' }],
      })),
    });

    expect(saved.timezone).toBe('America/New_York');
    expect(saved.bufferMinutes).toBe(15);
    const mondayRule = (saved.days as Array<{ dayOfWeek: number; intervals: Array<{ startTime: string; endTime: string }> }>).find(
      (d) => d.dayOfWeek === 1,
    )!;
    expect(mondayRule.intervals).toEqual([
      { startTime: '09:00', endTime: '12:00' },
      { startTime: '13:00', endTime: '17:00' },
    ]);

    // Multi-tenant isolation: Bob still has default UTC + 0 min buffer
    const bobAvail = await bob.get('/api/bookings/availability');
    expect(bobAvail.timezone).toBe('UTC');
    expect(bobAvail.bufferMinutes).toBe(0);

    // Create a 30-min event type for Admin
    const et = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      slug: 'consult',
      title: '30-Min Consultation',
      durationMinutes: 30,
      locationType: 'custom_link',
      locationValue: 'https://meet.example.com/consult',
    });
    expect(et.slug).toBe('consult');

    const monday = nextMondayDate();
    // In December, America/New_York is EST (UTC-5):
    //   09:00 ET = 14:00Z, 12:00 ET = 17:00Z
    //   13:00 ET = 18:00Z, 17:00 ET = 22:00Z
    const { slots } = await anon.get(`/api/public/book/admin/consult/slots?from=${monday}&to=${monday}`);
    const starts = (slots as Array<{ startIso: string }>).map((s) => s.startIso);

    // Morning window: 09:00 ET (14:00Z) through 11:30 ET (16:30Z)
    expect(starts).toContain(`${monday}T14:00:00.000Z`);
    expect(starts).toContain(`${monday}T16:30:00.000Z`);
    // Before 09:00 ET must not exist
    expect(starts).not.toContain(`${monday}T13:30:00.000Z`);
    expect(starts).not.toContain(`${monday}T13:45:00.000Z`);
    // Lunch break 12:00–13:00 ET (17:00Z–18:00Z) and crossing slots (11:45 ET = 16:45Z) must be blocked!
    expect(starts).not.toContain(`${monday}T16:45:00.000Z`);
    expect(starts).not.toContain(`${monday}T17:00:00.000Z`);
    expect(starts).not.toContain(`${monday}T17:30:00.000Z`);
    // Afternoon window: 13:00 ET (18:00Z) through 16:30 ET (21:30Z)
    expect(starts).toContain(`${monday}T18:00:00.000Z`);
    expect(starts).toContain(`${monday}T21:30:00.000Z`);
    // Past 17:00 ET must not exist
    expect(starts).not.toContain(`${monday}T21:45:00.000Z`);
    expect(starts).not.toContain(`${monday}T22:00:00.000Z`);

    // Attempting to book during the lunch break (12:00 ET = 17:00Z) fails with 409 Conflict
    expect(
      await anon.status('POST', '/api/public/book/admin/consult', {
        startIso: `${monday}T17:00:00.000Z`,
        guestName: 'Lunch Guest',
        guestEmail: 'lunch@guest.test',
      }),
    ).toBe(409);

    // Book 10:00–10:30 AM ET (15:00Z–15:30Z)
    const booking = await anon.post('/api/public/book/admin/consult', {
      startIso: `${monday}T15:00:00.000Z`,
      guestName: 'Morning Guest',
      guestEmail: 'morning@guest.test',
    });
    expect(booking.status).toBe('confirmed');

    // With 15-min buffer around 10:00–10:30 ET (15:00Z–15:30Z):
    //   09:15–09:45 ET (14:15Z) -> ALLOWED (leaves 15-min gap before 10:00)
    //   09:30–10:00 ET (14:30Z) -> BLOCKED (0-min gap before 10:00)
    //   09:45–10:15 ET (14:45Z) -> BLOCKED
    //   10:00–10:30 ET (15:00Z) -> BLOCKED (booked)
    //   10:30–11:00 ET (15:30Z) -> BLOCKED (within 15-min after-buffer)
    //   10:45–11:15 ET (15:45Z) -> ALLOWED (leaves 15-min gap after 10:30)
    const afterBook = await anon.get(`/api/public/book/admin/consult/slots?from=${monday}&to=${monday}`);
    const afterStarts = (afterBook.slots as Array<{ startIso: string }>).map((s) => s.startIso);
    expect(afterStarts).toContain(`${monday}T14:15:00.000Z`);
    expect(afterStarts).not.toContain(`${monday}T14:30:00.000Z`);
    expect(afterStarts).not.toContain(`${monday}T14:45:00.000Z`);
    expect(afterStarts).not.toContain(`${monday}T15:00:00.000Z`);
    expect(afterStarts).not.toContain(`${monday}T15:30:00.000Z`);
    expect(afterStarts).toContain(`${monday}T15:45:00.000Z`);

    // Direct booking inside the 15-min buffer (10:30 ET = 15:30Z) is rejected with 409
    expect(
      await anon.status('POST', '/api/public/book/admin/consult', {
        startIso: `${monday}T15:30:00.000Z`,
        guestName: 'Buffer Guest',
        guestEmail: 'buffer@guest.test',
      }),
    ).toBe(409);

    // Backwards compatibility: legacy single-interval payload without `intervals` or `bufferMinutes` still saves cleanly
    const legacySaved = await admin.put('/api/booking/availability', {
      timezone: 'UTC',
      days: [0, 1, 2, 3, 4, 5, 6].map((dow) => ({
        dayOfWeek: dow,
        startTime: '08:30',
        endTime: '16:30',
        isEnabled: dow === 2,
      })),
    });
    expect(legacySaved.bufferMinutes).toBe(0);
    const tuesday = (legacySaved.days as Array<{ dayOfWeek: number; intervals: Array<{ startTime: string; endTime: string }> }>).find(
      (d) => d.dayOfWeek === 2,
    )!;
    expect(tuesday.intervals).toEqual([{ startTime: '08:30', endTime: '16:30' }]);
  });
});
