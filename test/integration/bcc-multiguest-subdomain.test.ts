import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import worker from '../../src/worker/index';
import { Client, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { ensureBookingTables } from '../../src/booking/worker/schema';
import { ensureEsignTables } from '../../src/esign/worker/schema';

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

beforeEach(() => {
  fakes.reset();
});

describe('E-Sign BCC, Multi-Guest Bookings, Host Multi-Recipient Invite, and bookings.<domain> Subdomain', () => {
  it('delivers finalized sealed PDFs with per-mailbox default BCC and per-request BCC overrides, and logs activity', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    await ensureEsignTables(env.DB);

    const [box] = await admin.get('/api/mailboxes');

    // Configure per-mailbox default_document_bcc
    await admin.patch(`/api/mailboxes/${box.id}/settings`, {
      defaultDocumentBcc: 'legal@example.com, archive@example.com',
    });

    const settings = await admin.get(`/api/mailboxes/${box.id}/settings`);
    expect(settings.defaultDocumentBcc).toBe('legal@example.com, archive@example.com');

    const [boxAfter] = await admin.get('/api/mailboxes');
    expect(boxAfter.defaultDocumentBcc).toBe('legal@example.com, archive@example.com');

    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'BCC Mutual NDA',
      mode: 'starter_nda',
    });

    // Request 1 omits bccEmails -> inherits defaultDocumentBcc from mailbox
    const inheritedReq = await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Sam Signer',
      signerEmail: 'sam@partner.test',
      sendEmail: false,
    });
    expect(inheritedReq.request.bccEmails).toEqual(['legal@example.com', 'archive@example.com']);

    // Request 2 specifies explicit BCC override
    const reqRes = await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Riley Client',
      signerEmail: 'riley@client.test',
      bccEmails: 'compliance@example.com, ops@example.com',
      sendEmail: false,
    });
    expect(reqRes.request.bccEmails).toEqual(['compliance@example.com', 'ops@example.com']);

    // Complete public signing
    const guest = new Client();
    const token = reqRes.request.signingToken as string;
    const pubDoc = await guest.get(`/api/public/sign/${encodeURIComponent(token)}`);
    const submissions = (pubDoc.fields as Array<{ id: string; type: string }>).map((f) => ({
      fieldId: f.id,
      mode: 'typed' as const,
      value: f.type === 'date' ? '2026-12-10' : 'Riley Client',
    }));

    const sentBefore = fakes.state.resend.emails.length;
    const completed = await guest.post(`/api/public/sign/${encodeURIComponent(token)}`, {
      signerName: 'Riley Client',
      submissions,
      consentAccepted: true,
    });
    expect(completed.status).toBe('completed');
    expect(completed.emailSent).toBe(true);

    const completionEmails = fakes.state.resend.emails.slice(sentBefore);
    // One email to signer, one to sender mailbox; BCC included on exactly ONE dispatch so BCC recipients aren't duplicated
    expect(completionEmails.length).toBe(2);
    const withBcc = completionEmails.filter((m) => Array.isArray(m.bcc) && m.bcc.length > 0);
    expect(withBcc.length).toBe(1);
    expect(withBcc[0].bcc).toEqual(['compliance@example.com', 'ops@example.com']);
    expect((withBcc[0].attachments as Array<{ filename: string }>).some((a) => a.filename.endsWith('-signed-sealed.pdf'))).toBe(true);

    // Activity center logged the completion
    const activity = await admin.get('/api/activity');
    const signedLog = (activity.items as Array<{ eventType: string; description: string }>).find((i) => i.eventType === 'document.signed');
    expect(signedLog).toBeTruthy();
    expect(signedLog?.description).toContain('BCC sent to 2');
  });

  it('supports multi-guest public booking, multi-attendee .ics on confirm & cancel, and host Send Booking / Invite (both modes)', async () => {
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

    const ev = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      title: 'Team Kickoff',
      slug: 'team-kickoff',
      durationMinutes: 30,
      locationType: 'custom_link',
      locationValue: 'https://meet.example.com/kickoff',
    });

    // Clean bookings.<domain>/<slug> URL generated automatically!
    expect(ev.bookingUrl).toBe('https://bookings.example.com/team-kickoff');

    const day = nextWeekdayDate(4);
    const guest = new Client();
    const { slots } = await guest.get(`/api/public/book/${encodeURIComponent(ev.username)}/${encodeURIComponent(ev.slug)}/slots?from=${day}&to=${day}`);
    expect(slots.length).toBeGreaterThan(0);

    // 1. Public booking with additionalGuests
    const sentBeforeBook = fakes.state.resend.emails.length;
    const confirmed = await guest.post(`/api/public/book/${encodeURIComponent(ev.username)}/${encodeURIComponent(ev.slug)}`, {
      startIso: slots[0].startIso,
      guestName: 'Lead Guest',
      guestEmail: 'lead@client.test',
      guestTimezone: 'UTC',
      additionalGuests: ['tm1@client.test', 'tm2@client.test'],
    });
    expect(confirmed.additionalGuests).toEqual(['tm1@client.test', 'tm2@client.test']);
    expect(confirmed.emailSent).toBe(true);

    // Confirm .ics was emailed to primary guest, BOTH additional guests, AND host mailbox
    const bookEmails = fakes.state.resend.emails.slice(sentBeforeBook);
    const toList = bookEmails.flatMap((m) => (Array.isArray(m.to) ? (m.to as string[]) : []));
    expect(toList.some((x) => x.includes('lead@client.test'))).toBe(true);
    expect(toList.some((x) => x.includes('tm1@client.test'))).toBe(true);
    expect(toList.some((x) => x.includes('tm2@client.test'))).toBe(true);
    expect(toList.some((x) => x.includes('admin@example.com'))).toBe(true);

    // Verify downloadable .ics includes ATTENDEE entries for all guests
    const icsRes = await guest.request('GET', confirmed.icsDownloadUrl);
    const icsText = await icsRes.text();
    expect(icsText).toContain('mailto:lead@client.test');
    expect(icsText).toContain('mailto:tm1@client.test');
    expect(icsText).toContain('mailto:tm2@client.test');

    // Verify host bookings list returns additionalGuests
    const { bookings } = await admin.get('/api/booking/bookings?scope=upcoming');
    expect(bookings[0].additionalGuests).toEqual(['tm1@client.test', 'tm2@client.test']);

    // Cancel booking -> cancel.ics emailed to ALL guests + host
    const sentBeforeCancel = fakes.state.resend.emails.length;
    await guest.post(`/api/public/book/cancel/${encodeURIComponent(confirmed.cancelToken)}`, { reason: 'Rescheduling' });
    const cancelEmails = fakes.state.resend.emails.slice(sentBeforeCancel);
    const cancelTo = cancelEmails.flatMap((m) => (Array.isArray(m.to) ? (m.to as string[]) : []));
    expect(cancelTo.some((x) => x.includes('lead@client.test'))).toBe(true);
    expect(cancelTo.some((x) => x.includes('tm1@client.test'))).toBe(true);
    expect(cancelTo.some((x) => x.includes('tm2@client.test'))).toBe(true);
    expect(cancelTo.some((x) => x.includes('admin@example.com'))).toBe(true);

    // 2. Host "Send Booking / Invite" — Mode A: send_link
    const sentBeforeLink = fakes.state.resend.emails.length;
    const linkRes = await admin.post('/api/booking/send-invite', {
      eventTypeId: ev.id,
      mode: 'send_link',
      recipients: ['prospect1@co.test', 'prospect2@co.test'],
      message: 'Pick any open time next week!',
    });
    expect(linkRes.mode).toBe('send_link');
    expect(linkRes.sentCount).toBe(2);
    expect(linkRes.bookingUrl).toBe('https://bookings.example.com/team-kickoff');
    const linkEmails = fakes.state.resend.emails.slice(sentBeforeLink);
    expect(linkEmails.length).toBe(2);
    expect(String(linkEmails[0].html)).toContain('https://bookings.example.com/team-kickoff');

    // 3. Host "Send Booking / Invite" — Mode B: book_now
    const sentBeforeInstant = fakes.state.resend.emails.length;
    const instantRes = await admin.post('/api/booking/send-invite', {
      eventTypeId: ev.id,
      mode: 'book_now',
      recipients: ['exec1@co.test', 'exec2@co.test'],
      startIso: slots[1].startIso,
      guestTimezone: 'UTC',
      message: 'Executive alignment session',
    });
    expect(instantRes.mode).toBe('book_now');
    expect(instantRes.sentCount).toBe(2);
    expect(instantRes.booking.additionalGuests).toEqual(['exec2@co.test']);
    const instantEmails = fakes.state.resend.emails.slice(sentBeforeInstant);
    const instantTo = instantEmails.flatMap((m) => (Array.isArray(m.to) ? (m.to as string[]) : []));
    expect(instantTo.some((x) => x.includes('exec1@co.test'))).toBe(true);
    expect(instantTo.some((x) => x.includes('exec2@co.test'))).toBe(true);
    expect(instantTo.some((x) => x.includes('admin@example.com'))).toBe(true);

    // Multi-tenant isolation: another user cannot send invites using admin's Event Type
    await admin.post('/api/admin/users', {
      email: 'other@example.com',
      name: 'Other',
      password: 'Password1234!',
      role: 'member',
    });
    const other = new Client();
    await other.init();
    await other.post('/api/auth/login', { email: 'other@example.com', password: 'Password1234!' });
    await other.post('/api/account/password', { current: 'Password1234!', next: 'OtherPass1234!' });
    const denied = await other.request('POST', '/api/booking/send-invite', {
      eventTypeId: ev.id,
      mode: 'send_link',
      recipients: ['someone@co.test'],
    });
    expect(denied.status).toBe(404);
  });

  it('routes custom bookings.<domain> subdomain for directory (/), event (/:slug), and cancellation (/cancel/:token) without login', async () => {
    const admin = new Client();
    await setupInstance(admin);
    await ensureBookingTables(env.DB);
    const [box] = await admin.get('/api/mailboxes');

    await admin.patch(`/api/mailboxes/${box.id}/settings`, { brandLabel: 'Acme Advisory' });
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
      title: 'Discovery Session',
      slug: 'discovery-session',
      durationMinutes: 45,
      locationType: 'phone',
      locationValue: '+1-555-0199',
    });

    const fetchSubdomain = async (path: string) => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(`https://bookings.example.com${path}`), env, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    };

    // 1. GET https://bookings.example.com/ -> Public Booking Directory HTML
    const dirRes = await fetchSubdomain('/');
    expect(dirRes.status).toBe(200);
    const dirHtml = await dirRes.text();
    expect(dirHtml).toContain('Acme Advisory');
    expect(dirHtml).toContain('Discovery Session');
    expect(dirHtml).toContain('/discovery-session');

    // 2. GET https://bookings.example.com/discovery-session -> Public Booking Page HTML
    const evRes = await fetchSubdomain('/discovery-session');
    expect(evRes.status).toBe(200);
    const evHtml = await evRes.text();
    expect(evHtml).toContain('Discovery Session');
    expect(evHtml).toContain('Acme Advisory');

    // 3. Public JSON Portal & Domain-Slug Booking APIs
    const portalApiRes = await fetchSubdomain('/api/public/book/portal');
    expect(portalApiRes.status).toBe(200);
    const portalData = (await portalApiRes.json()) as { brandName: string; eventTypes: Array<{ slug: string }> };
    expect(portalData.brandName).toBe('Acme Advisory');
    expect(portalData.eventTypes.some((e) => e.slug === 'discovery-session')).toBe(true);

    const day = nextWeekdayDate(4);
    const slotsRes = await fetchSubdomain(`/api/public/book/domain/example.com/discovery-session/slots?from=${day}&to=${day}`);
    expect(slotsRes.status).toBe(200);
    const { slots } = (await slotsRes.json()) as { slots: Array<{ startIso: string }> };
    expect(slots.length).toBeGreaterThan(0);

    // Book directly through domain-slug endpoint and verify GET https://bookings.example.com/cancel/:token works
    const guest = new Client();
    const booked = await guest.post('/api/public/book/domain/example.com/discovery-session', {
      startIso: slots[0].startIso,
      guestName: 'Subdomain Client',
      guestEmail: 'sub@client.test',
    });
    expect(booked.eventTypeTitle).toBe('Discovery Session');

    const cancelPageRes = await fetchSubdomain(`/cancel/${encodeURIComponent(booked.cancelToken)}`);
    expect(cancelPageRes.status).toBe(200);
    const cancelHtml = await cancelPageRes.text();
    expect(cancelHtml).toContain('Discovery Session');
    expect(cancelHtml).toContain('Subdomain Client');
    expect(ev.bookingUrl).toBe('https://bookings.example.com/discovery-session');
    // Verify Cloudflare Custom Domain was automatically attached for bookings.example.com!
    expect(fakes.state.customDomains.some((d) => d.hostname === 'bookings.example.com' && d.service === 'openinbox')).toBe(true);
  });

  it('falls back safely to /book/:username/:slug when Cloudflare provisioning is denied, then activates bookings.<domain> on one-click API call', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await ensureBookingTables(env.DB);
    const [box] = await admin.get('/api/mailboxes');

    // Simulate missing Cloudflare Workers Custom Domain permission
    fakes.state.denied = [/\/workers\/domains/];

    const ev = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      title: 'Fallback Call',
      slug: 'fallback-call',
      durationMinutes: 15,
    });
    expect(ev.bookingsSubdomainActive).toBe(false);
    // Must NOT return a dead bookings.example.com link when provisioning failed!
    expect(ev.bookingUrl).toContain(`/book/${ev.username}/fallback-call`);

    const statusBefore = await admin.get('/api/booking/domains');
    expect(statusBefore.domains[0].active).toBe(false);

    // Multi-tenant isolation: member with no mailbox on this domain gets 403
    await admin.post('/api/admin/users', {
      email: 'nomailbox@example.com',
      name: 'No Mailbox',
      password: 'Password1234!',
      role: 'member',
    });
    const other = new Client();
    await other.init();
    await other.post('/api/auth/login', { email: 'nomailbox@example.com', password: 'Password1234!' });
    await other.post('/api/account/password', { current: 'Password1234!', next: 'OtherPass1234!' });
    const deniedRes = await other.request('POST', `/api/booking/domains/${domainId}/activate-subdomain`, {});
    expect(deniedRes.status).toBe(403);

    // Restore Cloudflare permission and trigger one-click activation
    fakes.state.denied = [];
    const activated = await admin.post(`/api/booking/domains/${domainId}/activate-subdomain`, {});
    expect(activated.active).toBe(true);
    expect(activated.hostname).toBe('bookings.example.com');
    expect(fakes.state.customDomains.some((d) => d.hostname === 'bookings.example.com')).toBe(true);

    // Event Type URL now automatically upgrades to https://bookings.example.com/fallback-call
    const { eventTypes } = await admin.get('/api/booking/event-types');
    expect(eventTypes[0].bookingsSubdomainActive).toBe(true);
    expect(eventTypes[0].bookingUrl).toBe('https://bookings.example.com/fallback-call');
  });
});
