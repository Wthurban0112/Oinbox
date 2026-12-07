import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { Client, deliver, email, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { buildIcsInvite } from '../../src/booking/worker/ics';
import { zonedMinutesToUtc } from '../../src/booking/worker/slots';
import { ensureBookingTables } from '../../src/booking/worker/schema';
import { sha256Hex } from '../../src/worker/lib/crypto';

const fakes = useFakeApis();

function makeMockAi(handler: (model: string, input: Record<string, unknown>, callIndex: number) => unknown) {
  let idx = 0;
  return {
    run: async (model: string, input: Record<string, unknown>) => handler(model, input, idx++),
  } as unknown as Ai;
}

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

describe('Phase 1: Cal.com-style Scheduling & Booking (src/booking/*)', () => {
  it('supports weekly availability, /book/:username/:slug slots, .ics invites, cancellation, and multi-tenant isolation', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');

    // Self-initializing schema call is idempotent on live D1
    await ensureBookingTables(env.DB);

    // Configure weekly availability (Mon-Fri 09:00-12:00 UTC)
    const avail = await admin.put('/api/booking/availability', {
      timezone: 'UTC',
      days: [0, 1, 2, 3, 4, 5, 6].map((d) => ({
        dayOfWeek: d,
        startTime: '09:00',
        endTime: '12:00',
        isEnabled: d >= 1 && d <= 5,
      })),
    });
    expect(avail.username).toBe('admin');
    expect(avail.timezone).toBe('UTC');

    // Create an Event Type tied to the business mailbox
    const et = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      slug: '30-min-intro-call',
      title: '30-Min Intro Call',
      description: 'Quick intro conversation.',
      durationMinutes: 30,
      locationType: 'custom_link',
      locationValue: 'https://meet.example.com/intro',
    });
    expect(et.bookingPath).toBe('/book/admin/30-min-intro-call');
    expect(et.durationMinutes).toBe(30);
    expect(et.locationType).toBe('custom_link');

    // Multi-tenant isolation: create a second user (Bob) who must NOT see or mutate Admin's booking types/bookings
    const bobUser = await admin.post('/api/admin/users', {
      email: 'bob@example.com',
      name: 'Bob Member',
      role: 'member',
      password: 'bob temporary password',
    });
    expect(bobUser.id).toBeTruthy();

    const bob = new Client();
    await bob.init();
    await bob.post('/api/auth/login', { email: 'bob@example.com', password: 'bob temporary password' });
    await bob.post('/api/account/password', { current: 'bob temporary password', next: 'bob permanent password 123' });

    const bobTypes = await bob.get('/api/booking/event-types');
    expect(bobTypes.eventTypes).toHaveLength(0);
    expect(await bob.status('DELETE', `/api/booking/event-types/${et.id}`)).toBe(404);

    // Public unauthenticated guest visits /book/admin/30-min-intro-call
    const guest = new Client();
    const pubInfo = await guest.get('/api/public/book/admin/30-min-intro-call');
    expect(pubInfo.title).toBe('30-Min Intro Call');
    expect(pubInfo.durationMinutes).toBe(30);

    const targetDate = nextWeekdayDate(4);
    const { slots } = await guest.get(`/api/public/book/admin/30-min-intro-call/slots?from=${targetDate}&to=${targetDate}`);
    expect(slots).toHaveLength(6); // 09:00, 09:30, 10:00, 10:30, 11:00, 11:30

    // Guest books the first slot
    const chosen = slots[0];
    const booking = await guest.post('/api/public/book/admin/30-min-intro-call', {
      startIso: chosen.startIso,
      guestName: 'Taylor Client',
      guestEmail: 'taylor@client.test',
      guestTimezone: 'America/New_York',
      guestNotes: 'Looking forward to discussing our rollout.',
    });
    expect(booking.status).toBe('confirmed');
    expect(booking.emailSent).toBe(true);
    expect(booking.cancelUrl).toContain(`/book/cancel/${booking.cancelToken}`);

    // Verify .ics confirmation emails were dispatched to both guest and host mailbox
    expect(fakes.state.resend.emails.length).toBeGreaterThanOrEqual(2);
    const guestMail = fakes.state.resend.emails.find((m) => JSON.stringify(m.to ?? '').includes('taylor@client.test'));
    expect(guestMail).toBeTruthy();
    expect(JSON.stringify(guestMail)).toContain(`/book/cancel/${booking.cancelToken}`);

    // Verify .ics download endpoint returns RFC 5545 VCALENDAR
    const icsRes = await guest.request('GET', booking.icsDownloadUrl);
    expect(icsRes.status).toBe(200);
    expect(icsRes.headers.get('content-type')).toContain('text/calendar');
    const icsText = await icsRes.text();
    expect(icsText).toContain('BEGIN:VCALENDAR');
    expect(icsText).toContain('METHOD:REQUEST');
    expect(icsText).toContain('END:VCALENDAR');

    // Double-booking the same slot is rejected with 409 Conflict
    const dupRes = await guest.request('POST', '/api/public/book/admin/30-min-intro-call', {
      startIso: chosen.startIso,
      guestName: 'Second Guest',
      guestEmail: 'second@client.test',
    });
    expect(dupRes.status).toBe(409);

    // Booked slot disappears from availability
    const { slots: afterBookSlots } = await guest.get(`/api/public/book/admin/30-min-intro-call/slots?from=${targetDate}&to=${targetDate}`);
    expect(afterBookSlots).toHaveLength(5);

    // Bob still cannot see or cancel Admin's booking
    const bobBookings = await bob.get('/api/booking/bookings?scope=upcoming');
    expect(bobBookings.bookings).toHaveLength(0);
    expect(await bob.status('POST', `/api/booking/bookings/${booking.id}/cancel`, {})).toBe(404);

    // Public cancel page lookup & cancellation via /api/public/book/cancel/:cancel_token
    const cancelInfo = await guest.get(`/api/public/book/cancel/${booking.cancelToken}`);
    expect(cancelInfo.status).toBe('confirmed');
    expect(cancelInfo.eventTypeTitle).toBe('30-Min Intro Call');

    await guest.post(`/api/public/book/cancel/${booking.cancelToken}`, { reason: 'Conflict came up' });

    // Slot reopens immediately after cancellation
    const { slots: reopenedSlots } = await guest.get(`/api/public/book/admin/30-min-intro-call/slots?from=${targetDate}&to=${targetDate}`);
    expect(reopenedSlots).toHaveLength(6);

    const { bookings: pastBookings } = await admin.get('/api/booking/bookings?scope=past');
    expect(pastBookings).toHaveLength(1);
    expect(pastBookings[0].status).toBe('cancelled');
  });

  it('infuses get_booking_links and get_upcoming_bookings tools into the AI Assistant side panel', async () => {
    const admin = new Client();
    await setupInstance(admin);
    const [box] = await admin.get('/api/mailboxes');

    await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      slug: 'chat-sync',
      title: 'Quick Sync',
      durationMinutes: 30,
      locationType: 'custom_link',
      locationValue: 'https://meet.example.com/sync',
    });

    await deliver(
      email({
        from: 'Jordan Lead <jordan@client.test>',
        to: 'admin@example.com',
        subject: 'Can we meet this week?',
        body: 'Would love to grab 30 minutes to discuss next steps.',
      }),
      { from: 'jordan@client.test', to: 'admin@example.com' },
    );
    const { threads } = await admin.get('/api/threads?view=inbox');
    const threadId = threads[0].id;

    admin.envOverride = {
      AI: makeMockAi((_model, _input, callIndex) => {
        if (callIndex === 0) {
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    { id: 'tc1', type: 'function', function: { name: 'get_booking_links', arguments: JSON.stringify({}) } },
                    { id: 'tc2', type: 'function', function: { name: 'get_upcoming_bookings', arguments: JSON.stringify({}) } },
                  ],
                },
              },
            ],
          };
        }
        if (callIndex === 1) {
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'tc3',
                      type: 'function',
                      function: {
                        name: 'save_reply_draft',
                        arguments: JSON.stringify({
                          threadId,
                          body: 'Hi Jordan,\n\nHappy to chat! You can pick a time that works for you here: /book/admin/chat-sync\n\nBest,\nAdmin',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        return {
          choices: [{ message: { role: 'assistant', content: 'I drafted a reply with your /book/admin/chat-sync link.' } }],
        };
      }),
    };

    const res = await admin.post('/api/ai/chat', {
      threadId,
      messages: [{ role: 'user', content: 'Draft a reply with my booking link' }],
    });
    expect(res.toolCalls.map((t: { name: string }) => t.name)).toEqual(['get_booking_links', 'get_upcoming_bookings', 'save_reply_draft']);
    expect(res.toolCalls.every((t: { ok: boolean }) => t.ok)).toBe(true);
    expect(res.draft.html).toContain('/book/admin/chat-sync');
  });

  it('builds pure TypeScript RFC 5545 .ics invites and DST-safe zoned timestamps', () => {
    const utcMs = zonedMinutesToUtc('2026-12-10', 9 * 60, 'America/New_York');
    expect(new Date(utcMs).toISOString()).toBe('2026-12-10T14:00:00.000Z');
    const ics = buildIcsInvite({
      uid: 'u1@example.com',
      method: 'REQUEST',
      startTimeUtc: utcMs,
      endTimeUtc: utcMs + 30 * 60_000,
      summary: 'Intro, Call; Team',
      description: 'Line 1\nLine 2',
      organizerName: 'Host',
      organizerEmail: 'host@example.com',
      attendeeName: 'Guest',
      attendeeEmail: 'guest@example.com',
    });
    expect(ics).toContain('SUMMARY:Intro\\, Call\\; Team');
    expect(ics).toContain('DESCRIPTION:Line 1\\nLine 2');
  });
});

describe('Phase 2: E-Signatures, R2 Storage, SHA-256 Audit Certificate & AI NDA Tool', () => {
  it('generates an NDA in R2, serves inline PDF preview, signs with SHA-256 audit certificate, and prevents re-signing', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');

    const created = await admin.post('/api/esign/requests', {
      mailboxId: box.id,
      mode: 'nda',
      signerName: 'Morgan Partner',
      signerEmail: 'morgan@partner.test',
      counterpartyCompany: 'Partner Labs Inc.',
      governingLaw: 'State of California, USA',
      sendEmail: true,
    });
    expect(created.emailSent).toBe(true);
    const req = created.request;
    expect(req.status).toBe('pending');
    expect(req.storageBackend).toBe('r2_binding');
    expect(req.originalSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(req.auditEvents.map((e: { eventType: string }) => e.eventType)).toEqual(['created', 'sent']);

    const r2Orig = await env.DOCS_R2!.get(`esign/${req.envelopeId}/original.pdf`);
    expect(r2Orig).not.toBeNull();
    const origBytes = new Uint8Array(await r2Orig!.arrayBuffer());
    expect(await sha256Hex(origBytes)).toBe(req.originalSha256);
    const origDoc = await PDFDocument.load(origBytes);
    const origPages = origDoc.getPageCount();
    expect(origPages).toBeGreaterThanOrEqual(1);

    const token = req.signingUrl.split('/sign/')[1];
    const signer = new Client();
    const view = await signer.get(`/api/public/sign/${token}`);
    expect(view.status).toBe('viewed');
    expect(view.auditEvents.some((e: { eventType: string }) => e.eventType === 'viewed')).toBe(true);

    const pdfRes = await signer.request('GET', `/api/public/sign/${token}/pdf`);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type')).toBe('application/pdf');
    expect(pdfRes.headers.get('x-frame-options')).toBe('SAMEORIGIN');

    const signed = await signer.post(`/api/public/sign/${token}`, {
      signerName: 'Morgan Partner',
      signatureType: 'typed',
      signatureData: 'Morgan Partner',
      consentAccepted: true,
    });
    expect(signed.status).toBe('signed');
    expect(signed.signedSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(signed.certificateSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(signed.signedSha256).not.toBe(req.originalSha256);
    expect(signed.emailSent).toBe(true);

    const r2Signed = await env.DOCS_R2!.get(`esign/${req.envelopeId}/signed-certified.pdf`);
    expect(r2Signed).not.toBeNull();
    const signedBytes = new Uint8Array(await r2Signed!.arrayBuffer());
    expect(await sha256Hex(signedBytes)).toBe(signed.signedSha256);
    const signedDoc = await PDFDocument.load(signedBytes);
    expect(signedDoc.getPageCount()).toBe(origPages + 1);

    const resAgain = await signer.request('POST', `/api/public/sign/${token}`, {
      signerName: 'Morgan Partner',
      signatureType: 'typed',
      signatureData: 'Morgan Partner',
      consentAccepted: true,
    });
    expect(resAgain.status).toBe(409);

    const detail = await admin.get(`/api/esign/requests/${req.id}`);
    expect(detail.status).toBe('signed');
    expect(detail.auditEvents.map((e: { eventType: string }) => e.eventType)).toEqual(['created', 'sent', 'viewed', 'signed', 'completed']);
  });

  it('supports AI "Draft NDA & Signing Link" tool in Mail while staying draft-only', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);

    await deliver(
      email({
        from: 'Casey Founder <casey@startup.test>',
        to: 'admin@example.com',
        subject: 'Partnership details',
        body: 'Can you send over an NDA before we share our architecture deck?',
      }),
      { from: 'casey@startup.test', to: 'admin@example.com' },
    );

    const { threads } = await admin.get('/api/threads?view=inbox');
    const threadId = threads[0].id;

    admin.envOverride = {
      AI: makeMockAi((_model, _input, callIndex) => {
        if (callIndex === 0) {
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'nda1',
                      type: 'function',
                      function: {
                        name: 'draft_nda_and_signing_link',
                        arguments: JSON.stringify({
                          signerName: 'Casey Founder',
                          signerEmail: 'casey@startup.test',
                          counterpartyCompany: 'Startup Co',
                          threadId,
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        return {
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'I generated a Mutual NDA for Casey Founder and saved a reply draft with the signing link in your Drafts folder.',
              },
            },
          ],
        };
      }),
    };

    const chatRes = await admin.post('/api/ai/chat', {
      threadId,
      messages: [{ role: 'user', content: 'Draft an NDA and signing link for Casey' }],
    });

    expect(chatRes.toolCalls).toHaveLength(1);
    expect(chatRes.toolCalls[0].name).toBe('draft_nda_and_signing_link');
    expect(chatRes.toolCalls[0].ok).toBe(true);
    expect(chatRes.draft).toBeTruthy();
    expect(chatRes.draft.html).toContain('/sign/');
    expect(fakes.state.resend.emails).toHaveLength(0);

    const { requests } = await admin.get('/api/esign/requests');
    expect(requests).toHaveLength(1);
    expect(requests[0].signerEmail).toBe('casey@startup.test');
    expect(requests[0].storageBackend).toBe('r2_binding');
  });
});
