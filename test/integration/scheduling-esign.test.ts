import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { Client, deliver, email, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { buildIcsInvite, zonedMinutesToUtc } from '../../src/worker/services/scheduling';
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

function nextWeekdayDate(daysAhead = 3): string {
  const dt = new Date(Date.now() + daysAhead * 86_400_000);
  while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) {
    dt.setUTCDate(dt.getUTCDate() + 1);
  }
  return dt.toISOString().slice(0, 10);
}

beforeEach(() => {
  fakes.reset();
});

describe('Phase 1: Scheduling & Booking', () => {
  it('computes D1 availability slots, prevents double booking, sends .ics invites, and supports cancellation', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');

    // Create a booking type with Mon-Fri 09:00-12:00 UTC availability
    const bt = await admin.post('/api/scheduling/types', {
      mailboxId: box.id,
      slug: 'discovery-30m',
      title: '30-min Discovery Call',
      description: 'Quick intro conversation.',
      durationMin: 30,
      minNoticeMin: 0,
      timezone: 'UTC',
      location: 'https://meet.example.com/discovery',
      rules: [1, 2, 3, 4, 5].map((d) => ({ dayOfWeek: d, startMin: 9 * 60, endMin: 12 * 60 })),
    });
    expect(bt.slug).toBe('discovery-30m');
    expect(bt.rules).toHaveLength(5);

    // Public client (no auth cookies) fetches booking page metadata & slots
    const guest = new Client();
    const pubInfo = await guest.get('/api/public/book/discovery-30m');
    expect(pubInfo.title).toBe('30-min Discovery Call');
    expect(pubInfo.durationMin).toBe(30);

    const targetDate = nextWeekdayDate(4);
    const { slots } = await guest.get(`/api/public/book/discovery-30m/slots?from=${targetDate}&to=${targetDate}`);
    expect(slots.length).toBe(6); // 09:00, 09:30, 10:00, 10:30, 11:00, 11:30

    // Guest books the first slot
    const chosen = slots[0];
    const booking = await guest.post('/api/public/book/discovery-30m', {
      startIso: chosen.startIso,
      guestName: 'Taylor Client',
      guestEmail: 'taylor@client.test',
      guestTimezone: 'America/New_York',
      notes: 'Looking forward to discussing the rollout.',
    });
    expect(booking.status).toBe('confirmed');
    expect(booking.icsSent).toBe(true);
    expect(booking.icsDownloadUrl).toContain('/api/public/book/ics/');

    // Verify .ics confirmation emails were dispatched through Resend (guest + host)
    expect(fakes.state.resend.emails.length).toBeGreaterThanOrEqual(2);
    const guestMail = fakes.state.resend.emails.find((m) => JSON.stringify(m.to ?? '').includes('taylor@client.test'));
    expect(guestMail).toBeTruthy();

    // Verify public .ics download endpoint returns valid RFC 5545 VCALENDAR
    const icsRes = await guest.request('GET', booking.icsDownloadUrl);
    expect(icsRes.status).toBe(200);
    expect(icsRes.headers.get('content-type')).toContain('text/calendar');
    const icsText = await icsRes.text();
    expect(icsText).toContain('BEGIN:VCALENDAR');
    expect(icsText).toContain('METHOD:REQUEST');
    expect(icsText).toContain(`UID:${booking.uid}`);
    expect(icsText).toContain('END:VCALENDAR');

    // Double-booking the same slot is rejected with 409 Conflict
    const dupRes = await guest.request('POST', '/api/public/book/discovery-30m', {
      startIso: chosen.startIso,
      guestName: 'Second Guest',
      guestEmail: 'second@client.test',
    });
    expect(dupRes.status).toBe(409);

    // The booked slot is no longer returned in available slots
    const { slots: remainingSlots } = await guest.get(`/api/public/book/discovery-30m/slots?from=${targetDate}&to=${targetDate}`);
    expect(remainingSlots).toHaveLength(5);
    expect(remainingSlots.some((s: { startIso: string }) => s.startIso === chosen.startIso)).toBe(false);

    // Date override marks the day unavailable
    await admin.put(`/api/scheduling/types/${bt.id}/overrides`, { date: targetDate, isUnavailable: true });
    const { slots: blockedSlots } = await guest.get(`/api/public/book/discovery-30m/slots?from=${targetDate}&to=${targetDate}`);
    expect(blockedSlots).toHaveLength(0);

    // Remove override, cancel booking via cancel token, and confirm slot reopens
    await admin.put(`/api/scheduling/types/${bt.id}/overrides`, { date: targetDate, remove: true });
    await guest.post(`/api/public/book/cancel/${booking.cancelToken}`, { reason: 'Conflict came up' });

    const { slots: reopenedSlots } = await guest.get(`/api/public/book/discovery-30m/slots?from=${targetDate}&to=${targetDate}`);
    expect(reopenedSlots).toHaveLength(6);

    const { bookings: pastBookings } = await admin.get('/api/scheduling/bookings?scope=past');
    expect(pastBookings).toHaveLength(1);
    expect(pastBookings[0].status).toBe('cancelled');
  });

  it('exposes AI calendar tools (list_booking_types, check_availability, list_bookings) to the Mail AI Assistant', async () => {
    const admin = new Client();
    await setupInstance(admin);
    const [box] = await admin.get('/api/mailboxes');

    await admin.post('/api/scheduling/types', {
      mailboxId: box.id,
      slug: 'chat-sync',
      title: 'Quick Sync',
      durationMin: 30,
      minNoticeMin: 0,
      timezone: 'UTC',
      rules: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ dayOfWeek: d, startMin: 10 * 60, endMin: 12 * 60 })),
    });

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
                    { id: 'tc1', type: 'function', function: { name: 'check_availability', arguments: JSON.stringify({ slug: 'chat-sync', maxSlots: 3 }) } },
                  ],
                },
              },
            ],
          };
        }
        return {
          choices: [{ message: { role: 'assistant', content: 'You have open slots available at /book/chat-sync.' } }],
        };
      }),
    };

    const res = await admin.post('/api/ai/chat', {
      messages: [{ role: 'user', content: 'What open slots do I have for Quick Sync?' }],
    });
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].name).toBe('check_availability');
    expect(res.toolCalls[0].ok).toBe(true);
    expect(res.reply).toContain('/book/chat-sync');
  });

  it('generates RFC 5545 .ics invites and converts zoned wall-clock minutes cleanly', () => {
    const utcMs = zonedMinutesToUtc('2026-12-10', 9 * 60, 'America/New_York');
    expect(new Date(utcMs).toISOString()).toBe('2026-12-10T14:00:00.000Z');
    const ics = buildIcsInvite({
      uid: 'u1@example.com',
      method: 'REQUEST',
      startAt: utcMs,
      endAt: utcMs + 30 * 60_000,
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

    // Create Mutual NDA envelope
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

    // Verify original PDF exists in native DOCS_R2 binding
    const r2Orig = await env.DOCS_R2!.get(`esign/${req.envelopeId}/original.pdf`);
    expect(r2Orig).not.toBeNull();
    const origBytes = new Uint8Array(await r2Orig!.arrayBuffer());
    expect(await sha256Hex(origBytes)).toBe(req.originalSha256);
    const origDoc = await PDFDocument.load(origBytes);
    const origPages = origDoc.getPageCount();
    expect(origPages).toBeGreaterThanOrEqual(1);

    // Public signer opens /sign/:token -> transitions to viewed & records audit event
    const token = req.signingUrl.split('/sign/')[1];
    const signer = new Client();
    const view = await signer.get(`/api/public/sign/${token}`);
    expect(view.status).toBe('viewed');
    expect(view.auditEvents.some((e: { eventType: string }) => e.eventType === 'viewed')).toBe(true);

    // Inline PDF preview allows SAMEORIGIN framing
    const pdfRes = await signer.request('GET', `/api/public/sign/${token}/pdf`);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type')).toBe('application/pdf');
    expect(pdfRes.headers.get('x-frame-options')).toBe('SAMEORIGIN');

    // Signer completes typed signature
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

    // Verify final sealed PDF in R2 has the appended Certificate of Completion page and exact SHA-256 match
    const r2Signed = await env.DOCS_R2!.get(`esign/${req.envelopeId}/signed-certified.pdf`);
    expect(r2Signed).not.toBeNull();
    const signedBytes = new Uint8Array(await r2Signed!.arrayBuffer());
    expect(await sha256Hex(signedBytes)).toBe(signed.signedSha256);
    const signedDoc = await PDFDocument.load(signedBytes);
    expect(signedDoc.getPageCount()).toBe(origPages + 1);

    // Re-signing must fail with 409 Conflict
    const resAgain = await signer.request('POST', `/api/public/sign/${token}`, {
      signerName: 'Morgan Partner',
      signatureType: 'typed',
      signatureData: 'Morgan Partner',
      consentAccepted: true,
    });
    expect(resAgain.status).toBe(409);

    // Authenticated detail reflects full chronological audit log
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

    // Strict draft-only check: no email was automatically sent by the AI tool!
    expect(fakes.state.resend.emails).toHaveLength(0);

    // And the envelope is listed in /api/esign/requests with R2 storage
    const { requests } = await admin.get('/api/esign/requests');
    expect(requests).toHaveLength(1);
    expect(requests[0].signerEmail).toBe('casey@startup.test');
    expect(requests[0].storageBackend).toBe('r2_binding');
  });
});
