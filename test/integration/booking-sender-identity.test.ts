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

  it('uses the specific mailbox display_name before parent user.name (ignoring generic defaults like master)', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    await ensureBookingTables(env.DB);

    // Rename parent admin account to generic "master"
    await env.DB.prepare("UPDATE users SET name = 'master' WHERE email = 'admin@example.com'").run();

    // Create mailbox fpowell@example.com with display_name "Frank Powell" and attach admin as member
    const frankMb = await admin.post('/api/admin/mailboxes', {
      localPart: 'fpowell',
      domainId,
      displayName: 'Frank Powell',
      kind: 'shared',
    });
    const adminUser = await env.DB.prepare("SELECT id FROM users WHERE email = 'admin@example.com'").first<{ id: number }>();
    await env.DB.prepare('INSERT OR IGNORE INTO mailbox_members (mailbox_id, user_id, can_send) VALUES (?, ?, 1)')
      .bind(frankMb.id, adminUser!.id)
      .run();

    // Create a second mailbox with empty display_name to verify generic "master" fallback skips to local-part
    const salesMb = await admin.post('/api/admin/mailboxes', {
      localPart: 'sales',
      domainId,
      displayName: '',
      kind: 'shared',
    });
    await env.DB.prepare('INSERT OR IGNORE INTO mailbox_members (mailbox_id, user_id, can_send) VALUES (?, ?, 1)')
      .bind(salesMb.id, adminUser!.id)
      .run();

    await admin.put('/api/booking/availability', {
      timezone: 'UTC',
      days: [0, 1, 2, 3, 4, 5, 6].map((d) => ({
        dayOfWeek: d,
        startTime: '09:00',
        endTime: '17:00',
        isEnabled: true,
      })),
    });

    const frankEv = await admin.post('/api/booking/event-types', {
      mailboxId: frankMb.id,
      title: 'Site Estimate',
      slug: 'site-estimate',
      durationMinutes: 30,
      senderMode: 'company',
      companySenderPrefix: 'booking+invite',
    });

    // 1. Send link as company -> From uses clean company name, body uses mailbox display_name "Frank Powell" (NOT "master")
    const beforeFrank = fakes.state.resend.emails.length;
    await admin.post('/api/booking/send-invite', {
      eventTypeId: frankEv.id,
      mode: 'send_link',
      recipients: ['prospect@client.test'],
    });
    const frankEmails = fakes.state.resend.emails.slice(beforeFrank);
    expect(frankEmails.length).toBe(1);
    expect(String(frankEmails[0].from)).toBe('Example <booking+invite@example.com>');
    expect(String(frankEmails[0].text)).toContain('Frank Powell invited you to schedule "Site Estimate"');
    expect(String(frankEmails[0].html)).toContain('<strong>Frank Powell</strong> invited you to schedule');
    expect(String(frankEmails[0].text)).not.toContain('master invited you');
    const frankReplyTo = Array.isArray(frankEmails[0].reply_to) ? frankEmails[0].reply_to.join(',') : String(frankEmails[0].reply_to ?? '');
    expect(frankReplyTo).toContain('fpowell@example.com');

    // 2. Book now as company -> confirmation body also uses "Frank Powell"
    const day = nextWeekdayDate(4);
    const guest = new Client();
    const { slots } = await guest.get(
      `/api/public/book/${encodeURIComponent(frankEv.username)}/${encodeURIComponent(frankEv.slug)}/slots?from=${day}&to=${day}`,
    );
    const beforeBook = fakes.state.resend.emails.length;
    await admin.post('/api/booking/send-invite', {
      eventTypeId: frankEv.id,
      mode: 'book_now',
      recipients: ['owner@client.test'],
      startIso: slots[0].startIso,
    });
    const bookEmails = fakes.state.resend.emails.slice(beforeBook);
    expect(String(bookEmails[0].from)).toBe('Example <booking+invite@example.com>');
    expect(String(bookEmails[0].text)).toContain('with Frank Powell is confirmed.');

    // 3. Mailbox with empty display_name owned by "master" -> skips generic "master" and uses mailbox local-part "sales"
    const salesEv = await admin.post('/api/booking/event-types', {
      mailboxId: salesMb.id,
      title: 'Sales Call',
      slug: 'sales-call',
      durationMinutes: 30,
      senderMode: 'company',
    });
    const beforeSales = fakes.state.resend.emails.length;
    await admin.post('/api/booking/send-invite', {
      eventTypeId: salesEv.id,
      mode: 'send_link',
      recipients: ['buyer@client.test'],
    });
    const salesEmails = fakes.state.resend.emails.slice(beforeSales);
    expect(String(salesEmails[0].from)).toBe('Example <booking+invite@example.com>');
    expect(String(salesEmails[0].text)).toContain('sales invited you to schedule "Sales Call"');
    expect(String(salesEmails[0].text)).not.toContain('master invited you');
  });

  it('greets recipients personally by explicit name or CRM contact full_name and falls back cleanly to "Hi,"', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    await ensureBookingTables(env.DB);
    const [box] = await admin.get('/api/mailboxes');

    // Give mailbox a clear display name
    await env.DB.prepare("UPDATE mailboxes SET display_name = 'Frank Powell' WHERE id = ?").bind(box.id).run();

    // Save a CRM contact for crmlead@client.test
    await admin.put('/api/crm/contact', {
      email: 'crmlead@client.test',
      fullName: 'Alex Carter',
      company: 'Carter Builders',
    });

    // Auto-lookup helper endpoint returns CRM full_name for authenticated user
    const lookupHit = await admin.get('/api/booking/contact-lookup?email=crmlead@client.test');
    expect(lookupHit.fullName).toBe('Alex Carter');
    const lookupMiss = await admin.get('/api/booking/contact-lookup?email=nobody@client.test');
    expect(lookupMiss.fullName).toBeNull();

    // Multi-tenant isolation: another user cannot see Admin's CRM contact via contact-lookup
    await admin.post('/api/admin/users', {
      email: 'peer@example.com',
      name: 'Peer User',
      role: 'member',
      password: 'peer temporary password',
    });
    const peer = new Client();
    await peer.init();
    await peer.post('/api/auth/login', { email: 'peer@example.com', password: 'peer temporary password' });
    await peer.post('/api/account/password', { current: 'peer temporary password', next: 'peer permanent pass 123' });
    const peerLookup = await peer.get('/api/booking/contact-lookup?email=crmlead@client.test');
    expect(peerLookup.fullName).toBeNull();

    await admin.put('/api/booking/availability', {
      timezone: 'UTC',
      days: [0, 1, 2, 3, 4, 5, 6].map((d) => ({
        dayOfWeek: d,
        startTime: '09:00',
        endTime: '17:00',
        isEnabled: true,
      })),
    });

    const ev = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      title: 'Project Review',
      slug: 'project-review',
      durationMinutes: 30,
      senderMode: 'company',
    });

    // 1. Host send_link to 4 recipients: structured object, "Name <email>", CRM-matched, and unknown
    const beforeLink = fakes.state.resend.emails.length;
    const linkRes = await admin.post('/api/booking/send-invite', {
      eventTypeId: ev.id,
      mode: 'send_link',
      recipients: [
        { email: 'john@client.test', name: 'John Doe' },
        'Maria Garcia <maria@client.test>',
        'crmlead@client.test',
        'unknown@client.test',
      ],
    });
    expect(linkRes.sentCount).toBe(4);
    const linkEmails = fakes.state.resend.emails.slice(beforeLink);
    const byRecipient = (addr: string) =>
      linkEmails.find((m) => Array.isArray(m.to) && (m.to as string[]).some((t) => t.toLowerCase().includes(addr)));

    const johnMail = byRecipient('john@client.test')!;
    expect(String(johnMail.text)).toMatch(/^Hi John Doe,\n\nFrank Powell invited you to schedule "Project Review"/);
    expect(String(johnMail.html)).toContain('<p>Hi John Doe,</p>');

    const mariaMail = byRecipient('maria@client.test')!;
    expect(String(mariaMail.text)).toMatch(/^Hi Maria Garcia,\n\nFrank Powell invited you to schedule "Project Review"/);
    expect(String(mariaMail.html)).toContain('<p>Hi Maria Garcia,</p>');

    const crmMail = byRecipient('crmlead@client.test')!;
    expect(String(crmMail.text)).toMatch(/^Hi Alex Carter,\n\nFrank Powell invited you to schedule "Project Review"/);
    expect(String(crmMail.html)).toContain('<p>Hi Alex Carter,</p>');

    const unknownMail = byRecipient('unknown@client.test')!;
    expect(String(unknownMail.text)).toMatch(/^Hi,\n\nFrank Powell invited you to schedule "Project Review"/);
    expect(String(unknownMail.html)).toContain('<p>Hi,</p>');

    // 2. Public booking confirmation greets primary guest + each additional guest individually
    const day = nextWeekdayDate(4);
    const guest = new Client();
    const { slots } = await guest.get(
      `/api/public/book/${encodeURIComponent(ev.username)}/${encodeURIComponent(ev.slug)}/slots?from=${day}&to=${day}`,
    );
    const beforePublic = fakes.state.resend.emails.length;
    await guest.post(`/api/public/book/${encodeURIComponent(ev.username)}/${encodeURIComponent(ev.slug)}`, {
      startIso: slots[0].startIso,
      guestName: 'Jane Doe',
      guestEmail: 'jane@client.test',
      additionalGuests: [
        { email: 'sam@client.test', name: 'Sam Rivera' },
        'crmlead@client.test',
        'anon@client.test',
      ],
    });
    const pubEmails = fakes.state.resend.emails.slice(beforePublic);
    const pubByRecipient = (addr: string) =>
      pubEmails.find((m) => Array.isArray(m.to) && (m.to as string[]).some((t) => t.toLowerCase().includes(addr)));

    expect(String(pubByRecipient('jane@client.test')!.text)).toMatch(/^Hi Jane Doe,\n/);
    expect(String(pubByRecipient('sam@client.test')!.text)).toMatch(/^Hi Sam Rivera,\n/);
    expect(String(pubByRecipient('crmlead@client.test')!.text)).toMatch(/^Hi Alex Carter,\n/);
    expect(String(pubByRecipient('anon@client.test')!.text)).toMatch(/^Hi,\n/);

    // 3. Host book_now with unnamed recipient falls back cleanly to "Hi," instead of email prefix
    const beforeBookNow = fakes.state.resend.emails.length;
    await admin.post('/api/booking/send-invite', {
      eventTypeId: ev.id,
      mode: 'book_now',
      recipients: ['noname@client.test', 'crmlead@client.test'],
      startIso: slots[1].startIso,
    });
    const bookNowEmails = fakes.state.resend.emails.slice(beforeBookNow);
    const bnByRecipient = (addr: string) =>
      bookNowEmails.find((m) => Array.isArray(m.to) && (m.to as string[]).some((t) => t.toLowerCase().includes(addr)));

    expect(String(bnByRecipient('noname@client.test')!.text)).toMatch(/^Hi,\n/);
    expect(String(bnByRecipient('crmlead@client.test')!.text)).toMatch(/^Hi Alex Carter,\n/);
  });
});
