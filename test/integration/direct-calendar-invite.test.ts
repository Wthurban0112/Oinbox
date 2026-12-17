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

describe('Direct Calendar Invite & Individual To: Dispatch + CRM Contact Picker', () => {
  it('sends private individual To: .ics invites per recipient with unique bookings/cancel tokens, auto-saves new CRM contacts, blocks public slots, and supports independent cancellation', async () => {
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

    // Send Direct Calendar Invite to 3 recipients with Company sender identity & auto-save new contacts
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
      saveNewContacts: true,
    });

    expect(res.sentCount).toBe(3);
    expect(res.totalRecipients).toBe(3);
    expect(res.failedRecipients).toHaveLength(0);
    expect(res.booking.eventTypeTitle).toBe('Project Walk-Through');
    expect(res.booking.locationValue).toBe('https://meet.google.com/proj-walk');
    expect(res.booking.status).toBe('confirmed');
    expect(res.bookings).toHaveLength(3);

    // Each recipient gets a unique booking id and cancel token
    const bookingIds = new Set((res.bookings as Array<{ id: number }>).map((b) => b.id));
    const cancelTokens = new Set((res.bookings as Array<{ cancelToken: string }>).map((b) => b.cancelToken));
    expect(bookingIds.size).toBe(3);
    expect(cancelTokens.size).toBe(3);

    // Inspect sent Resend emails (3 individual guest emails + 1 host summary copy = 4)
    const sentEmails = fakes.state.resend.emails as Array<{
      from: string;
      reply_to?: string | string[];
      to: string[];
      cc?: string[];
      bcc?: string[];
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

    // STRICT PRIVACY: Each recipient gets their own To: email with no cc/bcc and no other recipient addresses
    for (const [mail, expectedAddr, forbiddenAddrs] of [
      [johnMail!, 'john@client.test', ['jane@client.test', 'ops@client.test']],
      [janeMail!, 'jane@client.test', ['john@client.test', 'ops@client.test']],
      [opsMail!, 'ops@client.test', ['john@client.test', 'jane@client.test']],
    ] as const) {
      expect(mail.to).toHaveLength(1);
      expect(mail.to[0]).toContain(expectedAddr);
      expect(mail.cc ?? []).toHaveLength(0);
      expect(mail.bcc ?? []).toHaveLength(0);
      for (const other of forbiddenAddrs) {
        expect(mail.text).not.toContain(other);
      }
      const icsAtt = mail.attachments?.find((a) => a.filename === 'invite.ics');
      expect(icsAtt).toBeTruthy();
      const icsText = Buffer.from(icsAtt!.content, 'base64')
        .toString('utf8')
        .replace(/\r?\n[ \t]/g, '');
      expect(icsText).toContain('METHOD:REQUEST');
      expect(icsText).toContain('SUMMARY:Project Walk-Through');
      expect(icsText).toContain('LOCATION:https://meet.google.com/proj-walk');
      expect(icsText).toContain('Review site plans and Q1 milestone schedule.');
      expect(icsText).toContain(`mailto:${expectedAddr}`);
      for (const other of forbiddenAddrs) {
        expect(icsText).not.toContain(`mailto:${other}`);
      }
    }

    // Company From header + host mailbox display name in body + personalized greetings
    expect(johnMail!.from).toContain('Acme Construction');
    expect(johnMail!.from).toContain('booking+invite@');
    expect(johnMail!.text).toContain('Hi John Doe,');
    expect(johnMail!.text).toContain('Frank Powell invited you to "Project Walk-Through".');
    expect(johnMail!.text).toContain('Review site plans and Q1 milestone schedule.');
    expect(janeMail!.text).toContain('Hi Jane Carter,');
    expect(opsMail!.text).toMatch(/^Hi,\n/);

    // Auto-save new recipients persisted john@ and ops@ to crm_contacts without clobbering jane@'s company
    const savedJohn = await admin.get('/api/crm/contact?email=john%40client.test');
    expect(savedJohn.contact.id).toBeTruthy();
    expect(savedJohn.contact.fullName).toBe('John Doe');
    const savedOps = await admin.get('/api/crm/contact?email=ops%40client.test');
    expect(savedOps.contact.id).toBeTruthy();
    const savedJane = await admin.get('/api/crm/contact?email=jane%40client.test');
    expect(savedJane.contact.fullName).toBe('Jane Carter');
    expect(savedJane.contact.company).toBe('Carter Builders');

    // All 3 individual bookings appear in host Bookings list & each recipient's CRM 360 history
    const hostBookings = await admin.get('/api/booking/bookings?scope=upcoming');
    expect(hostBookings.bookings).toHaveLength(3);
    expect(hostBookings.bookings[0].eventTypeTitle).toBe('Project Walk-Through');
    expect(hostBookings.bookings[0].durationMinutes).toBe(45);
    expect(hostBookings.bookings[0].locationValue).toBe('https://meet.google.com/proj-walk');

    expect(
      (savedJohn.history.bookings as Array<{ eventTitle: string }>).some((b) => b.eventTitle === 'Project Walk-Through'),
    ).toBe(true);
    expect(
      (savedJane.history.bookings as Array<{ eventTitle: string }>).some((b) => b.eventTitle === 'Project Walk-Through'),
    ).toBe(true);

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

    // Cancelling just John's booking sends cancel email only to John + host (2 emails), leaving Jane & Ops confirmed
    const beforeCancelCount = sentEmails.length;
    await admin.post(`/api/booking/bookings/${res.bookings[0].id}/cancel`, { reason: 'Rescheduling' });
    const cancelEmails = sentEmails.slice(beforeCancelCount);
    expect(cancelEmails.length).toBe(2);
    const cancelIcsAtt = cancelEmails[0].attachments?.find((a) => a.filename === 'cancel.ics');
    expect(Buffer.from(cancelIcsAtt!.content, 'base64').toString('utf8')).toContain('METHOD:CANCEL');

    // Slot stays blocked until the remaining two independent bookings are also cancelled
    const slotsAfterFirstCancel = await anon.get(`/api/public/book/admin/intro-call/slots?from=${dateStr}&to=${dateStr}`);
    expect((slotsAfterFirstCancel.slots as Array<{ startIso: string }>).map((s) => s.startIso)).not.toContain(
      `${dateStr}T10:00:00.000Z`,
    );

    await admin.post(`/api/booking/bookings/${res.bookings[1].id}/cancel`, { reason: 'Rescheduling' });
    await admin.post(`/api/booking/bookings/${res.bookings[2].id}/cancel`, { reason: 'Rescheduling' });

    const slotsAfterAllCancelled = await anon.get(`/api/public/book/admin/intro-call/slots?from=${dateStr}&to=${dateStr}`);
    expect((slotsAfterAllCancelled.slots as Array<{ startIso: string }>).map((s) => s.startIso)).toContain(
      `${dateStr}T10:00:00.000Z`,
    );
  });

  it('searches and isolates GET /api/crm/contacts per user_id and dispatches individual To: booking links with optional CRM auto-save', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');
    await ensureBookingTables(env.DB);
    await ensureCrmTables(env.DB);

    const bob = await createMember(admin, 'bob-crm@example.com');
    const anon = new Client();
    await anon.init();

    // Unauthenticated request rejected
    expect(await anon.status('GET', '/api/crm/contacts')).toBe(401);

    // Seed CRM contacts for admin
    await admin.put('/api/crm/contact', {
      email: 'alice@northstar.test',
      fullName: 'Alice Vance',
      company: 'Northstar Logistics',
      tags: ['VIP', 'Enterprise'],
    });
    await admin.put('/api/crm/contact', {
      email: 'marcus@ridgeway.test',
      fullName: 'Marcus Bell',
      company: 'Ridgeway Civil',
      tags: ['Partner'],
    });

    // Seed a separate contact for Bob to verify strict multi-tenant isolation
    await bob.put('/api/crm/contact', {
      email: 'bob-private@other.test',
      fullName: 'Bob Private Client',
      company: 'Secret Co',
    });

    // Admin sees only their own contacts
    const allAdmin = await admin.get('/api/crm/contacts?limit=25');
    expect(allAdmin.contacts).toHaveLength(2);
    expect((allAdmin.contacts as Array<{ email: string }>).map((c) => c.email)).not.toContain('bob-private@other.test');

    // Search by company, name, email, and tag
    const byCompany = await admin.get('/api/crm/contacts?q=Northstar');
    expect(byCompany.contacts).toHaveLength(1);
    expect(byCompany.contacts[0].email).toBe('alice@northstar.test');
    expect(byCompany.contacts[0].full_name).toBe('Alice Vance');
    expect(byCompany.contacts[0].fullName).toBe('Alice Vance');
    expect(byCompany.contacts[0].company).toBe('Northstar Logistics');

    const byTag = await admin.get('/api/crm/contacts?q=Partner');
    expect(byTag.contacts).toHaveLength(1);
    expect(byTag.contacts[0].email).toBe('marcus@ridgeway.test');

    // Limit parameter respected
    const limited = await admin.get('/api/crm/contacts?limit=1');
    expect(limited.contacts).toHaveLength(1);

    // Bob sees ONLY Bob's contact, never Admin's
    const bobList = await bob.get('/api/crm/contacts?q=Alice');
    expect(bobList.contacts).toHaveLength(0);
    const bobAll = await bob.get('/api/crm/contacts');
    expect(bobAll.contacts).toHaveLength(1);
    expect(bobAll.contacts[0].email).toBe('bob-private@other.test');

    // Send Booking Link to 1 existing CRM contact + 1 brand-new recipient with saveNewContacts: true
    const et = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      slug: 'site-consult',
      title: 'Site Consultation',
      durationMinutes: 30,
      locationType: 'custom_link',
      locationValue: 'https://meet.example.com/site',
    });

    const sendRes = await admin.post('/api/booking/send-invite', {
      eventTypeId: et.id,
      mode: 'send_link',
      recipients: [
        { email: 'alice@northstar.test' }, // name from CRM -> Alice Vance
        { email: 'newlead@prospect.test', name: 'Sam Rivera' },
      ],
      saveNewContacts: true,
    });
    expect(sendRes.sentCount).toBe(2);

    const sentEmails = fakes.state.resend.emails as Array<{
      to: string[];
      cc?: string[];
      bcc?: string[];
      text: string;
    }>;
    expect(sentEmails).toHaveLength(2);
    const aliceMail = sentEmails.find((m) => m.to.some((t) => t.includes('alice@northstar.test')));
    const samMail = sentEmails.find((m) => m.to.some((t) => t.includes('newlead@prospect.test')));
    expect(aliceMail!.to).toHaveLength(1);
    expect(aliceMail!.cc ?? []).toHaveLength(0);
    expect(aliceMail!.bcc ?? []).toHaveLength(0);
    expect(aliceMail!.text).toContain('Hi Alice Vance,');
    expect(aliceMail!.text).not.toContain('newlead@prospect.test');

    expect(samMail!.to).toHaveLength(1);
    expect(samMail!.cc ?? []).toHaveLength(0);
    expect(samMail!.bcc ?? []).toHaveLength(0);
    expect(samMail!.text).toContain('Hi Sam Rivera,');
    expect(samMail!.text).not.toContain('alice@northstar.test');

    // Verify Sam Rivera was auto-saved to admin's crm_contacts
    const samSearch = await admin.get('/api/crm/contacts?q=Sam%20Rivera');
    expect(samSearch.contacts).toHaveLength(1);
    expect(samSearch.contacts[0].email).toBe('newlead@prospect.test');

    // Verify saveNewContacts: false does NOT save brand-new recipient
    await admin.post('/api/booking/send-invite', {
      eventTypeId: et.id,
      mode: 'send_link',
      recipients: [{ email: 'nosave@temp.test', name: 'Temp Guest' }],
      saveNewContacts: false,
    });
    const noSaveSearch = await admin.get('/api/crm/contacts?q=nosave%40temp.test');
    expect(noSaveSearch.contacts).toHaveLength(0);
  });

  it('tracks booking links and direct calendar invites in booking_invite_logs, surfaces them in CRM 360° Sent Invites, supports one-click Resend, and isolates by user_id', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');
    await ensureBookingTables(env.DB);
    await ensureCrmTables(env.DB);

    await env.DB.prepare('UPDATE mailboxes SET display_name = ?, brand_label = ? WHERE id = ?')
      .bind('Frank Powell', 'Civil Construction', box.id)
      .run();

    const bob = await createMember(admin, 'bob-invites@example.com');
    const anon = new Client();
    await anon.init();

    // Create Event Type
    const et = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      slug: '10-min-intro',
      title: '10-Min Intro Call',
      durationMinutes: 10,
      locationType: 'custom_link',
      locationValue: 'https://meet.example.com/10min',
      senderMode: 'company',
      companySenderPrefix: 'booking+invite',
    });

    // 1. Send a Booking Link invite to Juan Moraga
    await admin.post('/api/booking/send-invite', {
      eventTypeId: et.id,
      mode: 'send_link',
      recipients: [{ email: 'juan@moraga.test', name: 'Juan Moraga' }],
      message: 'Pick any slot that works for your crew.',
      senderMode: 'company',
      companySenderPrefix: 'booking+invite',
      saveNewContacts: true,
    });

    // 2. Send a Direct Calendar Invite to Juan Moraga
    const dateStr = nextWeekdayDate(6);
    await admin.post('/api/bookings/direct-invite', {
      mailboxId: box.id,
      title: 'Site Kickoff Walk-Through',
      date: dateStr,
      startTime: '14:00',
      timezone: 'UTC',
      durationMinutes: 30,
      location: 'https://meet.example.com/kickoff',
      recipients: [{ email: 'juan@moraga.test', name: 'Juan Moraga' }],
      notes: 'Bring updated blueprints.',
      senderMode: 'company',
      companySenderPrefix: 'booking+invite',
    });

    // Verify CRM 360° profile returns BOTH invites under history.sentInvites
    const crmProfile = await admin.get('/api/crm/contact?email=juan%40moraga.test');
    const sentInvites = crmProfile.history.sentInvites as Array<{
      id: string;
      inviteType: 'booking_link' | 'direct_invite';
      eventTitle: string;
      senderMode: 'user' | 'company';
      sentCount: number;
      meetingStartUtc: string | null;
      bookingId: number | null;
    }>;
    expect(sentInvites).toHaveLength(2);
    const linkInvite = sentInvites.find((i) => i.inviteType === 'booking_link');
    const directInvite = sentInvites.find((i) => i.inviteType === 'direct_invite');
    expect(linkInvite).toBeTruthy();
    expect(linkInvite!.eventTitle).toBe('10-Min Intro Call');
    expect(linkInvite!.senderMode).toBe('company');
    expect(linkInvite!.sentCount).toBe(1);

    expect(directInvite).toBeTruthy();
    expect(directInvite!.eventTitle).toBe('Site Kickoff Walk-Through');
    expect(directInvite!.senderMode).toBe('company');
    expect(directInvite!.sentCount).toBe(1);
    expect(directInvite!.meetingStartUtc).toBeTruthy();
    expect(directInvite!.bookingId).toBeGreaterThan(0);

    // Multi-tenant security: anonymous gets 401; Bob sees 0 invites and cannot resend Admin's invite (404)
    expect(await anon.status('POST', `/api/bookings/invites/${linkInvite!.id}/resend`)).toBe(401);
    const bobProfile = await bob.get('/api/crm/contact?email=juan%40moraga.test');
    expect(bobProfile.history.sentInvites).toHaveLength(0);
    expect(await bob.status('POST', `/api/bookings/invites/${linkInvite!.id}/resend`)).toBe(404);
    expect(await bob.status('POST', `/api/bookings/invites/${directInvite!.id}/resend`)).toBe(404);

    // 3. One-click Resend of Booking Link invite
    const sentEmails = fakes.state.resend.emails as Array<{
      from: string;
      to: string[];
      cc?: string[];
      bcc?: string[];
      subject: string;
      text: string;
      attachments?: Array<{ filename: string; content: string }>;
    }>;
    const beforeLinkResend = sentEmails.length;
    const linkResendRes = await admin.post(`/api/bookings/invites/${linkInvite!.id}/resend`);
    expect(linkResendRes.ok).toBe(true);
    expect(linkResendRes.invite.sentCount).toBe(2);

    const resentLinkEmails = sentEmails.slice(beforeLinkResend);
    expect(resentLinkEmails).toHaveLength(1);
    expect(resentLinkEmails[0].to).toEqual(['Juan Moraga <juan@moraga.test>']);
    expect(resentLinkEmails[0].cc ?? []).toHaveLength(0);
    expect(resentLinkEmails[0].bcc ?? []).toHaveLength(0);
    expect(resentLinkEmails[0].from).toContain('Civil Construction');
    expect(resentLinkEmails[0].from).toContain('booking+invite@');
    expect(resentLinkEmails[0].text).toContain('Hi Juan Moraga,');
    expect(resentLinkEmails[0].text).toContain('10-Min Intro Call');
    expect(resentLinkEmails[0].text).toContain('Pick any slot that works for your crew.');

    // 4. One-click Resend of Direct Calendar Invite (.ics)
    const beforeDirectResend = sentEmails.length;
    const directResendRes = await admin.post(`/api/bookings/invites/${directInvite!.id}/resend`);
    expect(directResendRes.ok).toBe(true);
    expect(directResendRes.invite.sentCount).toBe(2);

    const resentDirectEmails = sentEmails.slice(beforeDirectResend);
    expect(resentDirectEmails).toHaveLength(1);
    expect(resentDirectEmails[0].to).toEqual(['Juan Moraga <juan@moraga.test>']);
    expect(resentDirectEmails[0].cc ?? []).toHaveLength(0);
    expect(resentDirectEmails[0].bcc ?? []).toHaveLength(0);
    expect(resentDirectEmails[0].from).toContain('Civil Construction');
    expect(resentDirectEmails[0].text).toContain('Hi Juan Moraga,');
    expect(resentDirectEmails[0].text).toContain('Site Kickoff Walk-Through');
    expect(resentDirectEmails[0].text).toContain('Bring updated blueprints.');
    const resentIcsAtt = resentDirectEmails[0].attachments?.find((a) => a.filename === 'invite.ics');
    expect(resentIcsAtt).toBeTruthy();
    const resentIcsText = Buffer.from(resentIcsAtt!.content, 'base64')
      .toString('utf8')
      .replace(/\r?\n[ \t]/g, '');
    expect(resentIcsText).toContain('METHOD:REQUEST');
    expect(resentIcsText).toContain('SUMMARY:Site Kickoff Walk-Through');
    expect(resentIcsText).toContain('mailto:juan@moraga.test');

    // Confirm CRM profile now reflects sentCount = 2 for both invites & activity_logs recorded resends
    const updatedProfile = await admin.get('/api/crm/contact?email=juan%40moraga.test');
    const updatedInvites = updatedProfile.history.sentInvites as Array<{ id: string; sentCount: number }>;
    expect(updatedInvites.find((i) => i.id === linkInvite!.id)?.sentCount).toBe(2);
    expect(updatedInvites.find((i) => i.id === directInvite!.id)?.sentCount).toBe(2);

    const activity = await admin.get('/api/activity');
    expect(
      (activity.items as Array<{ title: string }>).some((item) => item.title.includes('Invite Resent: 10-Min Intro Call')),
    ).toBe(true);
    expect(
      (activity.items as Array<{ title: string }>).some((item) =>
        item.title.includes('Invite Resent: Site Kickoff Walk-Through'),
      ),
    ).toBe(true);
  });
});
