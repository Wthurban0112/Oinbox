import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { Client, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { ensureBookingTables } from '../../src/booking/worker/schema';
import { ensureCrmTables } from '../../src/crm/schema';

const fakes = useFakeApis();

async function connectResend(admin: Client, domainId: number) {
  await admin.post('/api/admin/providers', { type: 'resend', name: 'Resend', config: { apiKey: 're_test_key' } });
  for (let i = 0; i < 5; i++) {
    const r = await admin.post(`/api/admin/domains/${domainId}/setup`);
    if (r.done) break;
  }
}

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

function nextWeekdayDate(daysAhead = 5): string {
  const dt = new Date(Date.now() + daysAhead * 86_400_000);
  while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) {
    dt.setUTCDate(dt.getUTCDate() + 1);
  }
  return dt.toISOString().slice(0, 10);
}

beforeEach(() => {
  fakes.reset();
});

describe('Direct Calendar Invite (POST /api/bookings/direct-invite)', () => {
  it('sends an ad-hoc direct .ics calendar invite without requiring an Event Type, personalizes greetings via explicit name + CRM, uses Company sender mode, blocks public slots, logs activity, and supports cancellation & multi-tenant isolation', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');
    await ensureBookingTables(env.DB);
    await ensureCrmTables(env.DB);

    // Give host mailbox a human display_name + brand_label
    await env.DB.prepare('UPDATE mailboxes SET display_name = ?, brand_label = ? WHERE id = ?')
      .bind('Frank Powell', 'Acme Construction', box.id)
      .run();

    // Configure host availability in UTC
    await admin.put('/api/booking/availability', {
      timezone: 'UTC',
      days: [0, 1, 2, 3, 4, 5, 6].map((d) => ({
        dayOfWeek: d,
        startTime: '09:00',
        endTime: '17:00',
        isEnabled: d >= 1 && d <= 5,
      })),
    });

    // Save a CRM contact for recipient #2 so CRM auto-lookup resolves their name
    await admin.put('/api/crm/contact', {
      email: 'jane@client.test',
      fullName: 'Jane Carter',
      company: 'Carter Builders',
    });

    const bob = await createMember(admin, 'bob@example.com');
    const anon = new Client();
    await anon.init();

    const dateStr = nextWeekdayDate(5);

    // Multi-tenant & auth checks
    expect(
      await anon.status('POST', '/api/bookings/direct-invite', {
        mailboxId: box.id,
        title: 'Unauthorized Meeting',
        date: dateStr,
        startTime: '10:00',
        durationMinutes: 30,
        recipients: [{ email: 'john@client.test', name: 'John Doe' }],
      }),
    ).toBe(401);

    const bobStatus = await bob.status('POST', '/api/bookings/direct-invite', {
      mailboxId: box.id,
      title: 'Cross-Tenant Attempt',
      date: dateStr,
      startTime: '10:00',
      durationMinutes: 30,
      recipients: [{ email: 'john@client.test', name: 'John Doe' }],
    });
    expect([403, 404]).toContain(bobStatus);

    // Verify user currently has ZERO Event Types — direct invite must still succeed!
    expect((await admin.get('/api/booking/event-types')).eventTypes).toHaveLength(0);

    // Send Direct Calendar Invite to 3 recipients with Company sender identity
    const res = await admin.post('/api/bookings/direct-invite', {
      mailboxId: box.id,
      title: 'Project Walk-Through',
      date: dateStr,
      startTime: '10:00',
      timezone: 'UTC',
      durationMinutes: 45,
      location: 'https://meet.google.com/proj-walk',
      recipients: [
        { email: 'john@client.test', name: 'John Doe' },
        { email: 'jane@client.test' }, // resolved from crm_contacts -> Jane Carter
        { email: 'ops@client.test' }, // unnamed -> "Hi,"
      ],
      notes: 'Review site plans and Q1 milestone schedule.',
      senderMode: 'company',
      companySenderPrefix: 'booking+invite',
    });

    expect(res.sentCount).toBe(3);
    expect(res.totalRecipients).toBe(3);
    expect(res.failedRecipients).toHaveLength(0);
    expect(res.booking.eventTypeTitle).toBe('Project Walk-Through');
    expect(res.booking.locationValue).toBe('https://meet.google.com/proj-walk');
    expect(res.booking.status).toBe('confirmed');

    // Inspect sent Resend emails (3 guests + 1 host copy = 4)
    const sentEmails = fakes.state.resend.emails as Array<{
      from: string;
      reply_to?: string | string[];
      to: string[];
      subject: string;
      text: string;
      attachments?: Array<{ filename: string; content: string }>;
    }>;
    expect(sentEmails.length).toBe(4);
    const johnMail = sentEmails.find((m) => m.to.some((addr) => addr.includes('john@client.test')));
    const janeMail = sentEmails.find((m) => m.to.some((addr) => addr.includes('jane@client.test')));
    const opsMail = sentEmails.find((m) => m.to.some((addr) => addr.includes('ops@client.test')));
    expect(johnMail).toBeTruthy();
    expect(janeMail).toBeTruthy();
    expect(opsMail).toBeTruthy();

    // Company From header + Reply-To host mailbox + host mailbox display name in body
    expect(johnMail!.from).toContain('Acme Construction');
    expect(johnMail!.from).toContain('booking+invite@');
    expect(johnMail!.text).toContain('Hi John Doe,');
    expect(johnMail!.text).toContain('Frank Powell invited you to "Project Walk-Through".');
    expect(johnMail!.text).toContain('Review site plans and Q1 milestone schedule.');

    // CRM auto-lookup greeting for Jane, clean fallback greeting for unnamed ops@
    expect(janeMail!.text).toContain('Hi Jane Carter,');
    expect(opsMail!.text).toMatch(/^Hi,\n/);

    // Verify .ics attachment is valid RFC 5545 METHOD:REQUEST with all attendees & agenda
    const icsAtt = johnMail!.attachments?.find((a) => a.filename === 'invite.ics');
    expect(icsAtt).toBeTruthy();
    const icsText = Buffer.from(icsAtt!.content, 'base64')
      .toString('utf8')
      .replace(/\r?\n[ \t]/g, '');
    expect(icsText).toContain('METHOD:REQUEST');
    expect(icsText).toContain('SUMMARY:Project Walk-Through');
    expect(icsText).toContain('LOCATION:https://meet.google.com/proj-walk');
    expect(icsText).toContain('Review site plans and Q1 milestone schedule.');
    expect(icsText).toContain('mailto:john@client.test');
    expect(icsText).toContain('mailto:jane@client.test');
    expect(icsText).toContain('mailto:ops@client.test');

    // Booking appears in host Bookings list without needing any Event Type
    const hostBookings = await admin.get('/api/booking/bookings?scope=upcoming');
    expect(hostBookings.bookings).toHaveLength(1);
    expect(hostBookings.bookings[0].eventTypeTitle).toBe('Project Walk-Through');
    expect(hostBookings.bookings[0].durationMinutes).toBe(45);
    expect(hostBookings.bookings[0].locationValue).toBe('https://meet.google.com/proj-walk');

    // Public .ics download endpoint works for the ad-hoc booking
    const icsDownloadRes = await anon.request('GET', res.booking.icsDownloadUrl);
    expect(icsDownloadRes.status).toBe(200);
    expect(await icsDownloadRes.text()).toContain('SUMMARY:Project Walk-Through');

    // Direct invite automatically blocks the 10:00–10:45 UTC slot on public availability!
    const et = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      slug: 'intro-call',
      title: 'Intro Call',
      durationMinutes: 30,
      locationType: 'custom_link',
      locationValue: 'https://meet.example.com/intro',
    });
    expect(et.id).toBeGreaterThan(0);

    const slotsRes = await anon.get(`/api/public/book/admin/intro-call/slots?from=${dateStr}&to=${dateStr}`);
    const slotStarts = (slotsRes.slots as Array<{ startIso: string }>).map((s) => s.startIso);
    expect(slotStarts).not.toContain(`${dateStr}T10:00:00.000Z`);
    expect(slotStarts).not.toContain(`${dateStr}T10:30:00.000Z`);
    expect(slotStarts).toContain(`${dateStr}T09:00:00.000Z`);
    expect(slotStarts).toContain(`${dateStr}T11:00:00.000Z`);

    // Activity Center logged booking.created
    const activity = await admin.get('/api/activity');
    expect(
      (activity.items as Array<{ eventType: string; title: string }>).some(
        (item) => item.eventType === 'booking.created' && item.title.includes('Project Walk-Through'),
      ),
    ).toBe(true);

    // CRM 360 sidebar includes the ad-hoc booking for primary guest
    const crmRes = await admin.get('/api/crm/contact?email=john%40client.test');
    expect(
      (crmRes.history.bookings as Array<{ eventTitle: string }>).some((b) => b.eventTitle === 'Project Walk-Through'),
    ).toBe(true);

    // Cancelling the ad-hoc booking by host sends METHOD:CANCEL .ics and frees the slot
    const beforeCancelCount = sentEmails.length;
    await admin.post(`/api/booking/bookings/${res.booking.id}/cancel`, { reason: 'Rescheduling' });
    const cancelEmails = sentEmails.slice(beforeCancelCount);
    expect(cancelEmails.length).toBe(4);
    const cancelIcsAtt = cancelEmails[0].attachments?.find((a) => a.filename === 'cancel.ics');
    expect(Buffer.from(cancelIcsAtt!.content, 'base64').toString('utf8')).toContain('METHOD:CANCEL');

    const slotsAfterCancel = await anon.get(`/api/public/book/admin/intro-call/slots?from=${dateStr}&to=${dateStr}`);
    expect((slotsAfterCancel.slots as Array<{ startIso: string }>).map((s) => s.startIso)).toContain(
      `${dateStr}T10:00:00.000Z`,
    );
  });
});
