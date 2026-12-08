import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { Client, deliver, email, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { buildIcsInvite } from '../../src/booking/worker/ics';
import { zonedMinutesToUtc } from '../../src/booking/worker/slots';
import { ensureBookingTables } from '../../src/booking/worker/schema';
import { ensureEsignTables } from '../../src/esign/worker/schema';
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

    await ensureBookingTables(env.DB);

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

    // Multi-tenant isolation: Bob cannot see or delete Admin's event types or bookings
    await admin.post('/api/admin/users', {
      email: 'bob@example.com',
      name: 'Bob Member',
      role: 'member',
      password: 'bob temporary password',
    });
    const bob = new Client();
    await bob.init();
    await bob.post('/api/auth/login', { email: 'bob@example.com', password: 'bob temporary password' });
    await bob.post('/api/account/password', { current: 'bob temporary password', next: 'bob permanent password 123' });

    expect((await bob.get('/api/booking/event-types')).eventTypes).toHaveLength(0);
    expect(await bob.status('DELETE', `/api/booking/event-types/${et.id}`)).toBe(404);

    // Public booking flow
    const guest = new Client();
    const pubInfo = await guest.get('/api/public/book/admin/30-min-intro-call');
    expect(pubInfo.title).toBe('30-Min Intro Call');

    const targetDate = nextWeekdayDate(4);
    const { slots } = await guest.get(`/api/public/book/admin/30-min-intro-call/slots?from=${targetDate}&to=${targetDate}`);
    expect(slots).toHaveLength(6);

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
    expect(fakes.state.resend.emails.length).toBeGreaterThanOrEqual(2);

    const icsRes = await guest.request('GET', booking.icsDownloadUrl);
    expect(icsRes.status).toBe(200);
    expect(await icsRes.text()).toContain('METHOD:REQUEST');

    // Double booking blocked
    const dupRes = await guest.request('POST', '/api/public/book/admin/30-min-intro-call', {
      startIso: chosen.startIso,
      guestName: 'Second Guest',
      guestEmail: 'second@client.test',
    });
    expect(dupRes.status).toBe(409);

    // Bob cannot cancel Admin's booking
    expect(await bob.status('POST', `/api/booking/bookings/${booking.id}/cancel`, {})).toBe(404);

    // Guest cancels via /book/cancel/:cancel_token
    expect((await guest.get(`/api/public/book/cancel/${booking.cancelToken}`)).status).toBe('confirmed');
    await guest.post(`/api/public/book/cancel/${booking.cancelToken}`, { reason: 'Conflict came up' });
    const { slots: reopened } = await guest.get(`/api/public/book/admin/30-min-intro-call/slots?from=${targetDate}&to=${targetDate}`);
    expect(reopened).toHaveLength(6);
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
                          body: 'Hi Jordan,\n\nPick a time here: /book/admin/chat-sync\n\nBest,\nAdmin',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        return { choices: [{ message: { role: 'assistant', content: 'Drafted reply with /book/admin/chat-sync.' } }] };
      }),
    };

    const res = await admin.post('/api/ai/chat', {
      threadId,
      messages: [{ role: 'user', content: 'Draft a reply with my booking link' }],
    });
    expect(res.toolCalls.map((t: { name: string }) => t.name)).toEqual(['get_booking_links', 'get_upcoming_bookings', 'save_reply_draft']);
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

  it('sanitizes rich HTML descriptions, renders clickable links in confirmation emails, converts HTML cleanly for .ics, and keeps plain-text compatibility', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [mailbox] = await admin.get('/api/mailboxes');

    await admin.put('/api/booking/availability', {
      timezone: 'UTC',
      days: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
        dayOfWeek,
        startTime: '09:00',
        endTime: '17:00',
        isEnabled: true,
      })),
    });

    const dirtyHtml = [
      '<h2 style="font-size:32px">Meeting Agenda</h2>',
      '<p style="font-size:x-large"><strong>Welcome</strong> &amp; <span style="font-size: 20px; position: fixed; background: url(https://evil.test/x)"><em>quick prep</em></span>:</p>',
      '<ul>',
      '<li>Review <a href="https://example.com/prep" style="font-size:18px" onclick="alert(1)">Prep Doc</a></li>',
      '<li>Bring <u>top questions</u></li>',
      '</ul>',
      '<ol><li>Check audio</li><li>Join on time</li></ol>',
      '<script>alert("xss")</script>',
      '<iframe src="https://evil.example"></iframe>',
      '<a href="javascript:alert(1)">Unsafe Link</a>',
    ].join('');

    const created = await admin.post('/api/booking/event-types', {
      mailboxId: mailbox.id,
      title: 'Rich Prep Call',
      slug: 'rich-prep-call',
      description: dirtyHtml,
      durationMinutes: 30,
      locationType: 'custom_link',
      locationValue: 'https://meet.example.com/rich',
    });

    // Stored HTML preserves h2 + safe font-size styles (including keywords & links) while stripping dangerous tags/CSS
    expect(created.description).toContain('<h2 style="font-size:32px">Meeting Agenda</h2>');
    expect(created.description).toContain('<p style="font-size:24px">');
    expect(created.description).toContain('<span style="font-size:20px"><em>quick prep</em></span>');
    expect(created.description).toContain('style="font-size:18px"');
    expect(created.description).toContain('<strong>Welcome</strong>');
    expect(created.description).toContain('<u>top questions</u>');
    expect(created.description).toContain('href="https://example.com/prep"');
    expect(created.description).toContain('target="_blank"');
    expect(created.description).toContain('rel="noopener noreferrer"');
    expect(created.description).not.toContain('position');
    expect(created.description).not.toContain('url(');
    expect(created.description).not.toContain('<script');
    expect(created.description).not.toContain('<iframe');
    expect(created.description).not.toContain('onclick');
    expect(created.description).not.toContain('javascript:');

    // Public booking page endpoint returns the sanitized HTML description
    const anon = new Client();
    const pub = await anon.get('/api/public/book/admin/rich-prep-call');
    expect(pub.description).toBe(created.description);

    // Book a slot and verify HTML confirmation email + .ics plain-text conversion
    const targetDay = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const { slots } = await anon.get(`/api/public/book/admin/rich-prep-call/slots?from=${targetDay}&to=${targetDay}`);
    expect(slots.length).toBeGreaterThan(0);

    const confirmation = await anon.post('/api/public/book/admin/rich-prep-call', {
      startIso: slots[0].startIso,
      guestName: 'Morgan Guest',
      guestEmail: 'morgan@client.test',
      guestTimezone: 'UTC',
      guestNotes: 'Looking forward to it',
    });
    expect(confirmation.emailSent).toBe(true);

    const guestMail = fakes.state.resend.emails.find(
      (m) => (m.to as string[]).some((addr) => addr.includes('morgan@client.test')),
    ) as { html?: string; text?: string; attachments?: Array<{ filename: string; content: string }> } | undefined;
    expect(guestMail).toBeTruthy();

    // HTML confirmation email preserves custom font-size:32px & styled clickable links with zero XSS
    expect(guestMail?.html).toContain('font-size:32px">Meeting Agenda</h2>');
    expect(guestMail?.html).toContain('font-size:20px');
    expect(guestMail?.html).toContain('<strong>Welcome</strong>');
    expect(guestMail?.html).toContain('href="https://example.com/prep"');
    expect(guestMail?.html).toContain('text-decoration:underline');
    expect(guestMail?.html).not.toContain('position');
    expect(guestMail?.html).not.toContain('<script');
    expect(guestMail?.html).not.toContain('<iframe');
    expect(guestMail?.html).not.toContain('onclick');

    // Plain-text email & attached .ics preserve URLs, heading text, and list bullets without raw HTML tags
    expect(guestMail?.text).toContain('Meeting Agenda');
    expect(guestMail?.text).toContain('Prep Doc (https://example.com/prep)');
    expect(guestMail?.text).toContain('- Review Prep Doc (https://example.com/prep)');
    expect(guestMail?.text).toContain('1. Check audio');
    expect(guestMail?.text).not.toContain('<h2');
    expect(guestMail?.text).not.toContain('<strong>');

    const icsRaw = await anon.request('GET', `/api/public/book/ics/${confirmation.cancelToken}`);
    expect(icsRaw.status).toBe(200);
    const unfoldedIcs = (await icsRaw.text()).replace(/\r\n /g, '');
    expect(unfoldedIcs).toContain('Meeting Agenda');
    expect(unfoldedIcs).toContain('Prep Doc (https://example.com/prep)');
    expect(unfoldedIcs).toContain('- Bring top questions');
    expect(unfoldedIcs).toContain('1. Check audio');
    expect(unfoldedIcs).not.toContain('<h2');
    expect(unfoldedIcs).not.toContain('<a ');
    expect(unfoldedIcs).not.toContain('<script');

    // Backward compatibility: plain-text description stays clean plain text on save & renders safely
    const plainEv = await admin.post('/api/booking/event-types', {
      mailboxId: mailbox.id,
      title: 'Legacy Plain Call',
      slug: 'legacy-plain-call',
      description: 'First line.\nSecond line.',
      durationMinutes: 15,
    });
    expect(plainEv.description).toBe('First line.\nSecond line.');
  });

  it('bundles static R2 attachments, auto-generates linked E-Signature links in confirmation email & .ics, enforces multi-tenant isolation, and cleans up R2 objects on delete', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [mailbox] = await admin.get('/api/mailboxes');

    await ensureBookingTables(env.DB);
    await ensureEsignTables(env.DB);

    await admin.put('/api/booking/availability', {
      timezone: 'UTC',
      days: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
        dayOfWeek,
        startTime: '09:00',
        endTime: '17:00',
        isEnabled: true,
      })),
    });

    // Create a saved E-Signature template for Admin
    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: mailbox.id,
      title: 'Client Intake NDA',
      mode: 'starter_nda',
    });

    // Create a Booking Event Type linked to that E-Signature template
    const ev = await admin.post('/api/booking/event-types', {
      mailboxId: mailbox.id,
      title: 'Discovery & Onboarding',
      slug: 'discovery-onboarding',
      description: '<p>Let us kick off your project!</p>',
      durationMinutes: 30,
      locationType: 'custom_link',
      locationValue: 'https://meet.example.com/onboarding',
      linkedSignatureTemplateId: String(tpl.id),
    });
    expect(ev.linkedSignatureTemplateId).toBe(String(tpl.id));
    expect(ev.linkedSignatureTemplateTitle).toBe('Client Intake NDA');
    expect(ev.attachments).toEqual([]);

    // Upload 2 static attachments (PDF + PNG) via JSON base64 endpoint
    const pdfDoc = await PDFDocument.create();
    pdfDoc.addPage([400, 300]);
    const pdfBytes = await pdfDoc.save();
    const pdfB64 = Buffer.from(pdfBytes).toString('base64');
    const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const afterPdf = await admin.post(`/api/booking/event-types/${ev.id}/attachments`, {
      filename: 'Prep_Guide.pdf',
      contentType: 'application/pdf',
      dataBase64: pdfB64,
    });
    expect(afterPdf.attachments).toHaveLength(1);
    const pdfAtt = afterPdf.attachments[0];
    expect(pdfAtt.file_name).toBe('Prep_Guide.pdf');
    expect(pdfAtt.r2_key.startsWith('r2:')).toBe(true);
    expect(await env.DOCS_BUCKET!.head(pdfAtt.r2_key.slice(3))).not.toBeNull();

    const afterPng = await admin.post(`/api/booking/event-types/${ev.id}/attachments`, {
      filename: 'Office_Map.png',
      contentType: 'image/png',
      dataBase64: tinyPngB64,
    });
    expect(afterPng.attachments).toHaveLength(2);
    const pngAtt = afterPng.attachments[1];
    expect(await env.DOCS_BUCKET!.head(pngAtt.r2_key.slice(3))).not.toBeNull();

    // Multi-tenant isolation: Bob cannot upload/delete on Admin's event type or link Admin's template
    await admin.post('/api/admin/users', {
      email: 'bob@example.com',
      name: 'Bob Member',
      role: 'member',
      password: 'bob temporary password',
    });
    const bob = new Client();
    await bob.init();
    await bob.post('/api/auth/login', { email: 'bob@example.com', password: 'bob temporary password' });
    await bob.post('/api/account/password', { current: 'bob temporary password', next: 'bob permanent password 123' });

    expect(
      await bob.status('POST', `/api/booking/event-types/${ev.id}/attachments`, {
        filename: 'Sneaky.pdf',
        contentType: 'application/pdf',
        dataBase64: pdfB64,
      }),
    ).toBe(404);
    expect(await bob.status('DELETE', `/api/booking/event-types/${ev.id}/attachments/${pngAtt.id}`)).toBe(404);

    // Public guest books a slot -> bundles static files + auto-creates E-Signature request
    const guest = new Client();
    const targetDay = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const { slots } = await guest.get(`/api/public/book/admin/discovery-onboarding/slots?from=${targetDay}&to=${targetDay}`);
    expect(slots.length).toBeGreaterThan(0);

    const confirmation = await guest.post('/api/public/book/admin/discovery-onboarding', {
      startIso: slots[0].startIso,
      guestName: 'Jamie Prospect',
      guestEmail: 'jamie@prospect.test',
      guestTimezone: 'UTC',
      guestNotes: 'Excited to start',
    });
    expect(confirmation.emailSent).toBe(true);
    expect(confirmation.attachedFilesCount).toBe(2);
    expect(confirmation.signatureRequest).toBeTruthy();
    expect(confirmation.signatureRequest.templateTitle).toBe('Client Intake NDA');
    expect(confirmation.signatureRequest.signingPath).toMatch(/^\/sign\//);

    // Verify guest confirmation email includes invite.ics + both static files + prominent Review & Sign button
    const guestMail = fakes.state.resend.emails.find(
      (m) => (m.to as string[]).some((addr) => addr.includes('jamie@prospect.test')),
    ) as { html?: string; text?: string; attachments?: Array<{ filename: string; content: string }> } | undefined;
    expect(guestMail).toBeTruthy();
    const attNames = (guestMail?.attachments ?? []).map((a) => a.filename);
    expect(attNames).toEqual(['invite.ics', 'Prep_Guide.pdf', 'Office_Map.png']);
    expect(guestMail?.html).toContain('Review &amp; Sign Document');
    expect(guestMail?.html).toContain(confirmation.signatureRequest.signingPath);
    expect(guestMail?.text).toContain(confirmation.signatureRequest.signingPath);

    // Attached invite.ics references the personalized signing URL in DESCRIPTION
    const icsAtt = (guestMail?.attachments ?? []).find((a) => a.filename === 'invite.ics');
    expect(icsAtt).toBeTruthy();
    const icsDecoded = Buffer.from(icsAtt!.content, 'base64').toString('utf8').replace(/\r\n /g, '');
    expect(icsDecoded).toContain(confirmation.signatureRequest.signingPath);

    // Personalized signing link works immediately and is pre-filled with guest name/email
    const signingToken = confirmation.signatureRequest.signingPath.replace('/sign/', '');
    const publicSig = await guest.get(`/api/public/sign/${signingToken}`);
    expect(publicSig.signerName).toBe('Jamie Prospect');
    expect(publicSig.signerEmail).toBe('jamie@prospect.test');
    expect(publicSig.templateTitle).toBe('Client Intake NDA');

    // Storage cleanup 1: removing one attachment deletes its R2 object immediately
    const afterRemove = await admin.del(`/api/booking/event-types/${ev.id}/attachments/${pngAtt.id}`);
    expect(afterRemove.attachments).toHaveLength(1);
    expect(await env.DOCS_BUCKET!.head(pngAtt.r2_key.slice(3))).toBeNull();
    expect(await env.DOCS_BUCKET!.head(pdfAtt.r2_key.slice(3))).not.toBeNull();

    // Storage cleanup 2: deleting the Event Type deletes remaining R2 objects immediately
    await admin.del(`/api/booking/event-types/${ev.id}`);
    expect(await env.DOCS_BUCKET!.head(pdfAtt.r2_key.slice(3))).toBeNull();
  });
});

describe('Phase 2: DocuSeal-style Contracts & E-Sign (src/esign/*)', () => {
  it('manages templates with placed fields in DOCS_BUCKET R2, tracks viewed/completed, seals PDF with SHA-256 certificate, and enforces multi-tenant isolation', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');

    await ensureEsignTables(env.DB);

    // Create a starter Mutual NDA template (stored in DOCS_BUCKET R2)
    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'Mutual NDA — Standard',
      description: 'Mutual confidentiality agreement.',
      mode: 'starter_nda',
      governingLaw: 'State of California, USA',
    });
    expect(tpl.storageKind).toBe('r2');
    expect(tpl.fields.length).toBeGreaterThanOrEqual(4);

    // Update field coordinates like the visual Field Editor
    const updatedTpl = await admin.patch(`/api/esign/templates/${tpl.id}`, {
      fields: tpl.fields.map((f: { id: string; label: string }) => (f.id === 'sig-1' ? { ...f, label: 'Counterparty Signature' } : f)),
    });
    expect(updatedTpl.fields.find((f: { id: string }) => f.id === 'sig-1').label).toBe('Counterparty Signature');

    // Verify PDF exists in DOCS_BUCKET
    const r2TplObj = await env.DOCS_BUCKET!.get(tpl.fileKey.slice(3));
    expect(r2TplObj).not.toBeNull();
    const origPages = (await PDFDocument.load(new Uint8Array(await r2TplObj!.arrayBuffer()))).getPageCount();

    // Send signature request
    const created = await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Morgan Partner',
      signerEmail: 'morgan@partner.test',
      sendEmail: true,
    });
    expect(created.emailSent).toBe(true);
    const req = created.request;
    expect(req.status).toBe('pending');
    expect(req.signingPath).toMatch(/^\/sign\//);
    expect(req.auditLog.map((e: { event: string }) => e.event)).toEqual(['created', 'sent']);

    // Multi-tenant isolation: Bob cannot see Admin's template or request
    await admin.post('/api/admin/users', {
      email: 'bob@example.com',
      name: 'Bob Member',
      role: 'member',
      password: 'bob temporary password',
    });
    const bob = new Client();
    await bob.init();
    await bob.post('/api/auth/login', { email: 'bob@example.com', password: 'bob temporary password' });
    await bob.post('/api/account/password', { current: 'bob temporary password', next: 'bob permanent password 123' });
    expect((await bob.get('/api/esign/templates')).templates).toHaveLength(0);
    expect((await bob.get('/api/esign/requests')).requests).toHaveLength(0);
    expect(await bob.status('DELETE', `/api/esign/templates/${tpl.id}`)).toBe(404);

    // Public signing portal: opening logs viewed + IP + User-Agent
    const signer = new Client();
    const viewRes = await signer.request('GET', `/api/public/sign/${req.signingToken}`, undefined, {
      'cf-connecting-ip': '203.0.113.42',
      'user-agent': 'OpenInboxTestBrowser/1.0',
    });
    expect(viewRes.status).toBe(200);
    const view = (await viewRes.json()) as { status: string; viewedAt: number; auditLog: Array<{ event: string; ipAddress: string }> };
    expect(view.status).toBe('viewed');
    expect(view.viewedAt).toBeTruthy();
    expect(view.auditLog.find((e) => e.event === 'viewed')?.ipAddress).toBe('203.0.113.42');

    // Missing required field is rejected with 400
    expect(
      await signer.status('POST', `/api/public/sign/${req.signingToken}`, {
        signerName: 'Morgan Partner',
        submissions: [{ fieldId: 'sig-1', mode: 'typed', value: 'Morgan Partner' }],
        consentAccepted: true,
      }),
    ).toBe(400);

    // Adopt & Sign with all required fields filled
    const signed = await signer.post(`/api/public/sign/${req.signingToken}`, {
      signerName: 'Morgan Partner',
      submissions: [
        { fieldId: 'sig-1', mode: 'typed', value: 'Morgan Partner' },
        { fieldId: 'text-1', value: 'Morgan Partner, Partner Labs Inc.' },
        { fieldId: 'init-1', mode: 'typed', value: 'MP' },
        { fieldId: 'date-1', value: '2026-12-07' },
      ],
      consentAccepted: true,
    });
    expect(signed.status).toBe('completed');
    expect(signed.documentHashSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(signed.emailSent).toBe(true);

    // Verify sealed PDF in DOCS_BUCKET has appended Certificate of Completion page & exact SHA-256 match
    const finalReq = await admin.get(`/api/esign/requests/${req.id}`);
    expect(finalReq.status).toBe('completed');
    expect(finalReq.signedFileKey).toMatch(/^r2:/);
    const r2SignedObj = await env.DOCS_BUCKET!.get(finalReq.signedFileKey.slice(3));
    expect(r2SignedObj).not.toBeNull();
    const sealedBytes = new Uint8Array(await r2SignedObj!.arrayBuffer());
    expect(await sha256Hex(sealedBytes)).toBe(signed.documentHashSha256);
    expect((await PDFDocument.load(sealedBytes)).getPageCount()).toBe(origPages + 1);

    // Re-signing blocked with 409
    expect(
      await signer.status('POST', `/api/public/sign/${req.signingToken}`, {
        signerName: 'Morgan Partner',
        submissions: [{ fieldId: 'sig-1', mode: 'typed', value: 'Morgan Partner' }],
        consentAccepted: true,
      }),
    ).toBe(409);
  });

  it('falls back safely to chunked D1 storage when DOCS_BUCKET R2 binding is absent', async () => {
    const admin = new Client({ DOCS_BUCKET: undefined });
    await setupInstance(admin);
    const [box] = await admin.get('/api/mailboxes');

    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'D1 Fallback NDA',
      mode: 'starter_nda',
    });
    expect(tpl.storageKind).toBe('d1');
    expect(tpl.fileKey).toMatch(/^d1:/);

    // PDF downloads cleanly from D1 fallback
    const pdfRes = await admin.request('GET', tpl.pdfUrl);
    expect(pdfRes.status).toBe(200);
    const bytes = new Uint8Array(await pdfRes.arrayBuffer());
    expect(bytes.byteLength).toBeGreaterThan(500);
  });

  it('infuses list_signature_templates and create_signature_request into the AI Assistant side panel (draft-only)', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);

    await deliver(
      email({
        from: 'Casey Founder <casey@startup.test>',
        to: 'admin@example.com',
        subject: 'Send NDA please',
        body: 'Can you send over your NDA so we can share our architecture deck?',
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
                  tool_calls: [{ id: 't1', type: 'function', function: { name: 'list_signature_templates', arguments: JSON.stringify({}) } }],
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
                      id: 't2',
                      type: 'function',
                      function: {
                        name: 'create_signature_request',
                        arguments: JSON.stringify({
                          templateTitle: 'Mutual NDA',
                          signerName: 'Casey Founder',
                          signerEmail: 'casey@startup.test',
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
          choices: [{ message: { role: 'assistant', content: 'I generated a signing link for Casey and inserted it into your reply draft.' } }],
        };
      }),
    };

    const res = await admin.post('/api/ai/chat', {
      threadId,
      messages: [{ role: 'user', content: 'Draft an NDA reply for Casey' }],
    });
    expect(res.toolCalls.map((t: { name: string }) => t.name)).toEqual(['list_signature_templates', 'create_signature_request']);
    expect(res.toolCalls.every((t: { ok: boolean }) => t.ok)).toBe(true);
    expect(res.draft).toBeTruthy();
    expect(res.draft.html).toContain('/sign/');
    // Draft-only safety: AI never auto-sends emails
    expect(fakes.state.resend.emails).toHaveLength(0);
  });

  it('supports two-party sequential signing, separate post-signing packet delivery, and Chain-to-Booking CTA', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');

    // Build a 1-page Company Policy PDF to attach separately after all parties sign
    const policyDoc = await PDFDocument.create();
    policyDoc.addPage([612, 792]).drawText('Acme Company Policy v1');
    const policyBytes = await policyDoc.save();
    const policyB64 = Buffer.from(policyBytes).toString('base64');

    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'Dual-Company Mutual NDA',
      mode: 'starter_nda',
      postSignAttachmentBase64: `data:application/pdf;base64,${policyB64}`,
      postSignAttachmentName: 'Company_Policy.pdf',
      postSignDeliveryMode: 'separate_attachment',
      postSignBookingUrl: '/book/admin/kickoff-30m',
      postSignMessage: 'Welcome aboard! Review our policy and book your kickoff call below.',
    });
    expect(tpl.hasPostSignAttachment).toBe(true);
    expect(tpl.postSignAttachmentName).toBe('Company_Policy.pdf');
    expect(tpl.postSignDeliveryMode).toBe('separate_attachment');

    // Create a two-party request: External Recipient signs first -> Internal Countersigner signs second
    const created = await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Dana External',
      signerEmail: 'dana@counterparty.test',
      countersignerName: 'Alex Internal',
      countersignerEmail: 'alex@example.com',
      signingOrder: 'recipient_first',
      sendEmail: true,
    });
    const req = created.request;
    expect(req.signers).toHaveLength(2);
    const partyB = req.signers.find((s: { role: string }) => s.role === 'recipient');
    const partyA = req.signers.find((s: { role: string }) => s.role === 'sender');
    expect(partyB.status).toBe('pending');
    expect(partyA.status).toBe('waiting');
    expect(partyB.signingToken).not.toBe(partyA.signingToken);

    const guest = new Client();

    // Countersigner cannot sign out of order while status === 'waiting'
    expect(
      await guest.status('POST', `/api/public/sign/${partyA.signingToken}`, {
        signerName: 'Alex Internal',
        submissions: [
          { fieldId: 'sender-sig-1', mode: 'typed', value: 'Alex Internal' },
          { fieldId: 'sender-text-1', value: 'Alex Internal, CEO' },
          { fieldId: 'sender-date-1', value: '2026-12-07' },
        ],
        consentAccepted: true,
      }),
    ).toBe(409);

    // Party B (External Recipient) views and signs first -> awaits countersignature, does NOT finalize yet
    await guest.get(`/api/public/sign/${partyB.signingToken}`);
    const step1 = await guest.post(`/api/public/sign/${partyB.signingToken}`, {
      signerName: 'Dana External',
      submissions: [
        { fieldId: 'sig-1', mode: 'typed', value: 'Dana External' },
        { fieldId: 'text-1', value: 'Dana External, Counterparty LLC' },
        { fieldId: 'date-1', value: '2026-12-07' },
      ],
      consentAccepted: true,
    });
    expect(step1.status).toBe('awaiting_countersign');
    expect(step1.documentHashSha256).toBeNull();
    expect(step1.nextSignerEmail).toBe('alex@example.com');
    expect(step1.emailSent).toBe(true);

    // Verify internal countersigner received automated countersign email with their unique link
    const csMail = fakes.state.resend.emails.find((m) => JSON.stringify(m.to ?? '').includes('alex@example.com'));
    expect(csMail).toBeTruthy();
    expect(JSON.stringify(csMail)).toContain(`/sign/${partyA.signingToken}`);

    // Request is still NOT completed yet
    const midReq = await admin.get(`/api/esign/requests/${req.id}`);
    expect(midReq.status).not.toBe('completed');
    expect(midReq.awaitingCountersign).toBe(true);

    // Party A (Internal Countersigner) opens their link, sees Party B's prior submissions, and countersigns -> finalizes!
    const csView = await guest.get(`/api/public/sign/${partyA.signingToken}`);
    expect(csView.currentSigner.role).toBe('sender');
    expect(csView.priorSubmissions.length).toBeGreaterThanOrEqual(3);

    const beforeEmails = fakes.state.resend.emails.length;
    const step2 = await guest.post(`/api/public/sign/${partyA.signingToken}`, {
      signerName: 'Alex Internal',
      submissions: [
        { fieldId: 'sender-sig-1', mode: 'typed', value: 'Alex Internal' },
        { fieldId: 'sender-text-1', value: 'Alex Internal, CEO' },
        { fieldId: 'sender-date-1', value: '2026-12-07' },
      ],
      consentAccepted: true,
    });
    expect(step2.status).toBe('completed');
    expect(step2.documentHashSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(step2.emailSent).toBe(true);

    // Final completion emails delivered to all parties (recipient, countersigner, host mailbox)
    const completionEmails = fakes.state.resend.emails.slice(beforeEmails);
    expect(completionEmails.length).toBe(3);
    const danaFinal = completionEmails.find((m) => JSON.stringify(m.to ?? '').includes('dana@counterparty.test')) as {
      attachments?: Array<{ filename: string }>;
      html?: string;
      text?: string;
    };
    expect(danaFinal).toBeTruthy();
    expect(danaFinal.attachments?.map((a) => a.filename)).toContain('Company_Policy.pdf');
    expect(danaFinal.attachments?.length).toBe(2);
    expect(JSON.stringify(danaFinal)).toContain('/book/admin/kickoff-30m');
  });

  it('merges a multi-page custom PDF packet right before the SHA-256 Audit Certificate in merge_into_pdf mode', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');

    // Create a 2-page Onboarding Guide PDF to merge into the finalized signed agreement
    const guide = await PDFDocument.create();
    guide.addPage([612, 792]).drawText('Onboarding Guide - Page 1');
    guide.addPage([612, 792]).drawText('Onboarding Guide - Page 2');
    const guideB64 = Buffer.from(await guide.save()).toString('base64');

    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'NDA + Merged Welcome Packet',
      mode: 'starter_nda',
      postSignAttachmentBase64: `data:application/pdf;base64,${guideB64}`,
      postSignAttachmentName: 'Onboarding_Guide.pdf',
      postSignDeliveryMode: 'merge_into_pdf',
    });
    const origObj = await env.DOCS_BUCKET!.get(tpl.fileKey.slice(3));
    const origPages = (await PDFDocument.load(new Uint8Array(await origObj!.arrayBuffer()))).getPageCount();

    const { request: req } = await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Sam Client',
      signerEmail: 'sam@client.test',
      sendEmail: false,
    });

    const guest = new Client();
    const signed = await guest.post(`/api/public/sign/${req.signingToken}`, {
      signerName: 'Sam Client',
      submissions: [
        { fieldId: 'sig-1', mode: 'typed', value: 'Sam Client' },
        { fieldId: 'text-1', value: 'Sam Client, Client Inc.' },
        { fieldId: 'date-1', value: '2026-12-07' },
      ],
      consentAccepted: true,
    });
    expect(signed.status).toBe('completed');

    const finalReq = await admin.get(`/api/esign/requests/${req.id}`);
    const sealedObj = await env.DOCS_BUCKET!.get(finalReq.signedFileKey.slice(3));
    const sealedBytes = new Uint8Array(await sealedObj!.arrayBuffer());
    expect(await sha256Hex(sealedBytes)).toBe(signed.documentHashSha256);

    // Combined PDF has: original agreement pages + 2 merged guide pages + 1 Audit Certificate page!
    const combinedDoc = await PDFDocument.load(sealedBytes);
    expect(combinedDoc.getPageCount()).toBe(origPages + 2 + 1);
  });

  it('surfaces sending provider rejections with email_failed audit logs and supports Resend Email on pending/viewed requests', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    const [box] = await admin.get('/api/mailboxes');
    await ensureEsignTables(env.DB);

    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'Resend Test NDA',
      mode: 'starter_nda',
    });

    // No sending provider connected yet -> invite email fails gracefully with explicit emailError & email_failed audit event
    const created = await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Riley Partner',
      signerEmail: 'riley@partner.test',
      sendEmail: true,
    });
    expect(created.emailSent).toBe(false);
    expect(typeof created.emailError).toBe('string');
    expect(created.emailError.length).toBeGreaterThan(0);
    expect(created.request.auditLog.some((e: { event: string }) => e.event === 'email_failed')).toBe(true);

    // Multi-tenant isolation: Bob cannot resend Admin's request
    await admin.post('/api/admin/users', {
      email: 'bob@example.com',
      name: 'Bob Member',
      role: 'member',
      password: 'bob temporary password',
    });
    const bob = new Client();
    await bob.init();
    await bob.post('/api/auth/login', { email: 'bob@example.com', password: 'bob temporary password' });
    await bob.post('/api/account/password', { current: 'bob temporary password', next: 'bob permanent password 123' });
    expect(await bob.status('POST', `/api/esign/requests/${created.request.id}/resend`, {})).toBe(404);

    // Connect Resend and click Resend Email -> succeeds and appends a 'sent' audit event
    await connectResend(admin, domainId);
    const resent = await admin.post(`/api/esign/requests/${created.request.id}/resend`, {});
    expect(resent.emailSent).toBe(true);
    expect(resent.recipientEmail).toBe('riley@partner.test');
    expect(resent.request.auditLog.at(-1).event).toBe('sent');
    expect(
      fakes.state.resend.emails.some((m) => (m.to as string[]).some((addr) => addr.includes('riley@partner.test'))),
    ).toBe(true);
  });
});
