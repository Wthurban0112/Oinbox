import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { Client, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { ensureBookingTables } from '../../src/booking/worker/schema';

const fakes = useFakeApis();

async function connectResend(admin: Client, domainId: number) {
  await admin.post('/api/admin/providers', { type: 'resend', name: 'Resend', config: { apiKey: 're_test_key' } });
  for (let i = 0; i < 5; i++) {
    const r = await admin.post(`/api/admin/domains/${domainId}/setup`);
    if (r.done) break;
  }
}

function nextWeekdayDate(daysAhead = 4): string {
  const dt = new Date(Date.now() + daysAhead * 86_400_000);
  while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) {
    dt.setUTCDate(dt.getUTCDate() + 1);
  }
  return dt.toISOString().slice(0, 10);
}

function unfoldIcs(ics: string): string {
  return ics.replace(/\r\n[ \t]/g, '');
}

beforeEach(() => {
  fakes.reset();
});

describe('Booking Invite Sender Identity (Send as User vs. Send as Company)', () => {
  it('defaults existing and new event types to user mode, and applies company sender identity (From, Reply-To, ICS ORGANIZER + host ATTENDEE) on confirm & cancel', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    await ensureBookingTables(env.DB);
    const [box] = await admin.get('/api/mailboxes');

    await admin.put('/api/booking/availability', {
      timezone: 'UTC',
      days: [0, 1, 2, 3, 4, 5, 6].map((d) => ({
        dayOfWeek: d,
        startTime: '09:00',
        endTime: '17:00',
        isEnabled: true,
      })),
    });

    // 1. Default event type -> 'user' mode (backwards compatible)
    const userEv = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      title: 'Personal Intro',
      slug: 'personal-intro',
      durationMinutes: 30,
    });
    expect(userEv.senderMode).toBe('user');
    expect(userEv.companySenderPrefix).toBe('booking+invite');

    const day = nextWeekdayDate(4);
    const guest = new Client();
    const { slots: userSlots } = await guest.get(
      `/api/public/book/${encodeURIComponent(userEv.username)}/${encodeURIComponent(userEv.slug)}/slots?from=${day}&to=${day}`,
    );
    expect(userSlots.length).toBeGreaterThan(0);

    const beforeUserBook = fakes.state.resend.emails.length;
    const userBooking = await guest.post(
      `/api/public/book/${encodeURIComponent(userEv.username)}/${encodeURIComponent(userEv.slug)}`,
      {
        startIso: userSlots[0].startIso,
        guestName: 'Taylor Guest',
        guestEmail: 'taylor@guest.test',
      },
    );
    const userEmails = fakes.state.resend.emails.slice(beforeUserBook);
    expect(userEmails.length).toBe(2);
    expect(String(userEmails[0].from)).toContain('admin@example.com');
    expect(userEmails[0].reply_to).toBeUndefined();

    const userIcs = unfoldIcs(await (await guest.request('GET', userBooking.icsDownloadUrl)).text());
    expect(userIcs).toContain('mailto:admin@example.com');
    expect(userIcs).toMatch(/ORGANIZER;CN="[^"]*":mailto:admin@example\.com/);

    // 2. Configure mailbox brand_label and switch to Send as Company
    await admin.patch(`/api/mailboxes/${box.id}/settings`, {
      brandLabel: 'Acme Advisory',
    });

    const companyEv = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      title: 'Company Consultation',
      slug: 'company-consultation',
      durationMinutes: 30,
      senderMode: 'company',
      companySenderPrefix: 'booking+invite',
    });
    expect(companyEv.senderMode).toBe('company');
    expect(companyEv.companySenderPrefix).toBe('booking+invite');
    expect(companyEv.mailboxBrandLabel).toBe('Acme Advisory');

    const { slots: companySlots } = await guest.get(
      `/api/public/book/${encodeURIComponent(companyEv.username)}/${encodeURIComponent(companyEv.slug)}/slots?from=${day}&to=${day}`,
    );
    const beforeCompanyBook = fakes.state.resend.emails.length;
    const companyBooking = await guest.post(
      `/api/public/book/${encodeURIComponent(companyEv.username)}/${encodeURIComponent(companyEv.slug)}`,
      {
        startIso: companySlots[0].startIso,
        guestName: 'Morgan Client',
        guestEmail: 'morgan@client.test',
        additionalGuests: ['teammate@client.test'],
      },
    );

    const companyEmails = fakes.state.resend.emails.slice(beforeCompanyBook);
    // Primary guest, additional guest, and host mailbox
    expect(companyEmails.length).toBe(3);
    for (const msg of companyEmails) {
      expect(String(msg.from)).toContain('Acme Advisory');
      expect(String(msg.from)).toContain('booking+invite@example.com');
      const replyTo = Array.isArray(msg.reply_to) ? msg.reply_to.join(',') : String(msg.reply_to ?? '');
      expect(replyTo).toContain('admin@example.com');
    }

    // Downloadable .ics must have company ORGANIZER and host ATTENDEE
    const companyIcs = unfoldIcs(await (await guest.request('GET', companyBooking.icsDownloadUrl)).text());
    expect(companyIcs).toContain('ORGANIZER;CN="Acme Advisory":mailto:booking+invite@example.com');
    expect(companyIcs).toMatch(/ATTENDEE;[^:\r\n]*PARTSTAT=ACCEPTED[^:\r\n]*:mailto:admin@example\.com/);
    expect(companyIcs).toContain('mailto:morgan@client.test');
    expect(companyIcs).toContain('mailto:teammate@client.test');

    // Cancellation email & cancel.ics must also match company organizer + Reply-To + host attendee
    const beforeCancel = fakes.state.resend.emails.length;
    await guest.post(`/api/public/book/cancel/${encodeURIComponent(companyBooking.cancelToken)}`, {
      reason: 'Moving to next week',
    });
    const cancelEmails = fakes.state.resend.emails.slice(beforeCancel);
    expect(cancelEmails.length).toBe(3);
    expect(String(cancelEmails[0].from)).toContain('Acme Advisory');
    expect(String(cancelEmails[0].from)).toContain('booking+invite@example.com');
    const cancelReplyTo = Array.isArray(cancelEmails[0].reply_to) ? cancelEmails[0].reply_to.join(',') : String(cancelEmails[0].reply_to ?? '');
    expect(cancelReplyTo).toContain('admin@example.com');
  });

  it('supports per-invite Send as Company / Send as User overrides in Send Booking / Invite and falls back to domain when brand_label is unset', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    await ensureBookingTables(env.DB);
    const [box] = await admin.get('/api/mailboxes');

    await admin.put('/api/booking/availability', {
      timezone: 'UTC',
      days: [0, 1, 2, 3, 4, 5, 6].map((d) => ({
        dayOfWeek: d,
        startTime: '09:00',
        endTime: '17:00',
        isEnabled: true,
      })),
    });

    // Event Type defaults to 'user' mode, with NO brand_label set on mailbox
    const ev = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      title: 'Project Sync',
      slug: 'project-sync',
      durationMinutes: 30,
    });

    // 1. Override to 'company' with custom prefix in send_link mode -> strips TLD and capitalizes ('Example')
    const beforeLink = fakes.state.resend.emails.length;
    const linkRes = await admin.post('/api/booking/send-invite', {
      eventTypeId: ev.id,
      mode: 'send_link',
      recipients: ['client1@partner.test'],
      senderMode: 'company',
      companySenderPrefix: 'scheduling+team',
    });
    expect(linkRes.sentCount).toBe(1);
    const linkEmails = fakes.state.resend.emails.slice(beforeLink);
    expect(linkEmails.length).toBe(1);
    expect(String(linkEmails[0].from)).toBe('Example <scheduling+team@example.com>');
    // Email body copy keeps the actual host user's name (NOT the company name or domain)
    expect(String(linkEmails[0].text)).toContain('Admin Person invited you to schedule "Project Sync"');
    expect(String(linkEmails[0].html)).toContain('<strong>Admin Person</strong> invited you to schedule');
    const linkReplyTo = Array.isArray(linkEmails[0].reply_to) ? linkEmails[0].reply_to.join(',') : String(linkEmails[0].reply_to ?? '');
    expect(linkReplyTo).toContain('admin@example.com');

    // 2. Override to 'company' in book_now mode -> confirmed .ics uses custom company sender + host attendee
    const day = nextWeekdayDate(5);
    const guest = new Client();
    const { slots } = await guest.get(
      `/api/public/book/${encodeURIComponent(ev.username)}/${encodeURIComponent(ev.slug)}/slots?from=${day}&to=${day}`,
    );
    const beforeBookNow = fakes.state.resend.emails.length;
    const bookNowRes = await admin.post('/api/booking/send-invite', {
      eventTypeId: ev.id,
      mode: 'book_now',
      recipients: ['exec@partner.test'],
      startIso: slots[0].startIso,
      senderMode: 'company',
      companySenderPrefix: 'booking+vip',
    });
    expect(bookNowRes.sentCount).toBe(1);
    const bookNowEmails = fakes.state.resend.emails.slice(beforeBookNow);
    expect(bookNowEmails.length).toBe(2);
    expect(String(bookNowEmails[0].from)).toBe('Example <booking+vip@example.com>');
    expect(String(bookNowEmails[0].text)).toContain('with Admin Person is confirmed.');

    const bookNowIcs = unfoldIcs(await (await guest.request('GET', bookNowRes.booking.icsDownloadUrl)).text());
    expect(bookNowIcs).toContain('ORGANIZER;CN="Example":mailto:booking+vip@example.com');
    expect(bookNowIcs).toMatch(/ATTENDEE;[^:\r\n]*PARTSTAT=ACCEPTED[^:\r\n]*:mailto:admin@example\.com/);

    // 3. Switch Event Type default to 'company', then override back to 'user' on send_link
    await admin.patch(`/api/booking/event-types/${ev.id}`, {
      senderMode: 'company',
      companySenderPrefix: 'booking+invite',
    });
    const beforeUserOverride = fakes.state.resend.emails.length;
    await admin.post('/api/booking/send-invite', {
      eventTypeId: ev.id,
      mode: 'send_link',
      recipients: ['direct@partner.test'],
      senderMode: 'user',
    });
    const userOverrideEmails = fakes.state.resend.emails.slice(beforeUserOverride);
    expect(userOverrideEmails.length).toBe(1);
    expect(String(userOverrideEmails[0].from)).toContain('admin@example.com');
    expect(String(userOverrideEmails[0].text)).toContain('Admin Person invited you to schedule "Project Sync"');
    expect(userOverrideEmails[0].reply_to).toBeUndefined();
  });
});
