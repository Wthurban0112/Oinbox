import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { Client, deliver, email, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { ensureActivityTables } from '../../src/activity/schema';
import {
  LIGHTWEIGHT_FOLLOWUP_MODEL,
  MAX_AI_FOLLOWUP_DRAFTS_PER_RUN,
  runProactiveFollowups,
} from '../../src/activity/followups';
import { ensureBookingTables } from '../../src/booking/worker/schema';
import { ensureEsignTables } from '../../src/esign/worker/schema';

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

beforeEach(() => {
  fakes.reset();
});

describe('Activity Center, Live Unread Polling & Neuron-Safe Proactive Follow-Ups (src/activity/*)', () => {
  it('logs AI auto-drafts, bookings, cancellations, and e-sign views/signatures, supports filters & read states, and enforces multi-tenant isolation', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');

    await ensureActivityTables(env.DB);
    await ensureBookingTables(env.DB);
    await ensureEsignTables(env.DB);

    // 1. AI Auto-Draft creation on inbound email
    await admin.patch(`/api/mailboxes/${box.id}/settings`, { aiAutoDraftEnabled: true });
    const prevAi = env.AI;
    try {
      (env as unknown as { AI: Ai }).AI = makeMockAi((_model, input) => {
        const sys = String((input.messages as Array<{ content: string }>)?.[0]?.content ?? '');
        if (sys.toLowerCase().includes('prompt-injection')) return { response: 'SAFE' };
        return { response: 'Hi Dana, thanks for reaching out! I will follow up shortly.' };
      });
      await deliver(
        email({
          from: 'Dana Lead <dana@prospect.test>',
          to: 'admin@example.com',
          subject: 'Enterprise Quote Inquiry',
          body: 'Could you share pricing for 25 seats?',
        }),
        { from: 'dana@prospect.test', to: 'admin@example.com' },
      );
    } finally {
      (env as unknown as { AI?: Ai }).AI = prevAi;
    }

    // 2. Booking creation & cancellation
    await admin.put('/api/booking/availability', {
      timezone: 'UTC',
      days: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
        dayOfWeek,
        startTime: '09:00',
        endTime: '17:00',
        isEnabled: true,
      })),
    });
    await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      title: 'Intro Sync',
      slug: 'intro-sync',
      durationMinutes: 30,
    });
    const guest = new Client();
    const targetDay = new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10);
    const { slots } = await guest.get(`/api/public/book/admin/intro-sync/slots?from=${targetDay}&to=${targetDay}`);
    const booking = await guest.post('/api/public/book/admin/intro-sync', {
      startIso: slots[0].startIso,
      guestName: 'Alex Guest',
      guestEmail: 'alex@guest.test',
    });
    await guest.post(`/api/public/book/cancel/${booking.cancelToken}`, { reason: 'Rescheduling' });

    // 3. E-Signature document viewed & signed
    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'Master Services NDA',
      mode: 'starter_nda',
    });
    const { request: sigReq } = await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Casey Signer',
      signerEmail: 'casey@acme.test',
      sendEmail: false,
    });
    await guest.get(`/api/public/sign/${sigReq.signingToken}`);
    await guest.post(`/api/public/sign/${sigReq.signingToken}`, {
      signerName: 'Casey Signer',
      submissions: [
        { fieldId: 'sig-1', mode: 'typed', value: 'Casey Signer' },
        { fieldId: 'text-1', value: 'Casey Signer, Acme' },
        { fieldId: 'date-1', value: '2026-12-08' },
      ],
      consentAccepted: true,
    });

    // Verify full feed & filter endpoints
    const allFeed = await admin.get('/api/activity');
    const types = allFeed.items.map((i: { eventType: string }) => i.eventType);
    expect(types).toContain('ai.draft_created');
    expect(types).toContain('booking.created');
    expect(types).toContain('booking.cancelled');
    expect(types).toContain('document.viewed');
    expect(types).toContain('document.signed');
    expect(allFeed.unreadCount).toBeGreaterThanOrEqual(5);

    const aiFeed = await admin.get('/api/activity?filter=ai');
    expect(aiFeed.items.every((i: { eventType: string }) => i.eventType === 'ai.draft_created')).toBe(true);
    expect(aiFeed.items[0].actionUrl).toMatch(/^\/mail\/\d+\/drafts\/\d+$/);

    const bookingFeed = await admin.get('/api/activity?filter=bookings');
    expect(bookingFeed.items).toHaveLength(2);
    expect(bookingFeed.items[0].actionUrl).toBe('/calendar?tab=bookings');

    const sigFeed = await admin.get('/api/activity?filter=signatures');
    expect(sigFeed.items).toHaveLength(2);
    expect(sigFeed.items[0].actionUrl).toBe('/esign');

    // Lightweight polling endpoint
    const unread = await admin.get('/api/activity/unread');
    expect(unread.unreadCount).toBe(allFeed.unreadCount);
    expect(unread.latest.length).toBeGreaterThan(0);

    // Multi-tenant isolation: Bob cannot see Admin's activity or mark it read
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

    const bobFeed = await bob.get('/api/activity');
    expect(bobFeed.items).toHaveLength(0);
    expect(bobFeed.unreadCount).toBe(0);
    expect(await bob.status('POST', `/api/activity/${allFeed.items[0].id}/read`, {})).toBe(404);

    // Mark single item read, then mark all read
    await admin.post(`/api/activity/${allFeed.items[0].id}/read`, {});
    const afterOne = await admin.get('/api/activity/unread');
    expect(afterOne.unreadCount).toBe(allFeed.unreadCount - 1);

    await admin.post('/api/activity/read-all', {});
    const afterAll = await admin.get('/api/activity/unread');
    expect(afterAll.unreadCount).toBe(0);
  });

  it('runs neuron-safe proactive follow-ups: 0 AI neurons for >48h unsigned docs, max 3 AI drafts/run for >72h unanswered threads on opted-in mailboxes, and no duplicate nudges', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');

    await ensureActivityTables(env.DB);
    await ensureEsignTables(env.DB);

    // Opt in this mailbox for proactive follow-ups
    await admin.patch(`/api/mailboxes/${box.id}/settings`, { proactiveFollowupEnabled: true });
    const boxSettings = await admin.get(`/api/mailboxes/${box.id}/settings`);
    expect(boxSettings.proactiveFollowupEnabled).toBe(true);

    // Create 1 unsigned signature request aged > 48 hours (60h ago)
    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'Stalled Partnership NDA',
      mode: 'starter_nda',
    });
    const { request: staleDoc } = await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Jordan Stalled',
      signerEmail: 'jordan@slow.test',
      sendEmail: false,
    });
    const sixtyHoursAgo = Date.now() - 60 * 60 * 60 * 1000;
    await env.DB.prepare('UPDATE signature_requests SET created_at = ? WHERE id = ?').bind(sixtyHoursAgo, staleDoc.id).run();

    // Seed 4 unanswered sent threads aged > 72 hours (96h ago) to verify the hard MAX 3 AI cap per run!
    const ninetySixHoursAgo = Date.now() - 96 * 60 * 60 * 1000;
    for (let i = 1; i <= 4; i++) {
      const tid = 900_000 + i;
      const mid = 910_000 + i;
      await env.DB.batch([
        env.DB
          .prepare(
            `INSERT INTO threads (id, mailbox_id, folder, subject, subject_norm, snippet, participants, message_count, unread_count, draft_count, last_message_at, updated_at)
             VALUES (?, ?, 'archive', ?, ?, ?, ?, 1, 0, 0, ?, ?)`,
          )
          .bind(
            tid,
            box.id,
            `Proposal #${i}`,
            `proposal #${i}`,
            `Checking in on proposal #${i}`,
            JSON.stringify([{ name: `Client ${i}`, address: `client${i}@acme.test` }]),
            ninetySixHoursAgo - i * 1000,
            ninetySixHoursAgo - i * 1000,
          ),
        env.DB
          .prepare(
            `INSERT INTO messages (id, thread_id, mailbox_id, direction, status, message_id, from_addr, from_name, to_addrs, cc_addrs, bcc_addrs, subject, snippet, sent_at, is_read, created_at)
             VALUES (?, ?, ?, 'out', 'sent', ?, ?, 'Admin', ?, '[]', '[]', ?, ?, ?, 1, ?)`,
          )
          .bind(
            mid,
            tid,
            box.id,
            `<sent-${i}@example.com>`,
            'admin@example.com',
            JSON.stringify([{ name: `Client ${i}`, address: `client${i}@acme.test` }]),
            `Proposal #${i}`,
            `Here is proposal #${i} for your review.`,
            ninetySixHoursAgo - i * 1000,
            ninetySixHoursAgo - i * 1000,
          ),
        env.DB
          .prepare('INSERT INTO message_bodies (message_id, subject, from_text, to_text, text, html) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(mid, `Proposal #${i}`, 'admin@example.com', `client${i}@acme.test`, `Here is proposal #${i} for your review.`, `<p>Here is proposal #${i}.</p>`),
      ]);
    }

    const modelsCalled: string[] = [];
    const prevAi = env.AI;
    try {
      (env as unknown as { AI: Ai }).AI = makeMockAi((model) => {
        modelsCalled.push(model);
        return { response: 'Hi there, just checking in to see if you had a chance to review our proposal.' };
      });

      // Run 1 via manual authenticated endpoint
      const run1 = await admin.post('/api/activity/run-followups', {});
      expect(run1.unsignedDocumentsNudged).toBe(1);
      expect(run1.threadsDrafted).toBe(MAX_AI_FOLLOWUP_DRAFTS_PER_RUN); // Hard-capped at 3!
      expect(run1.aiModelUsed).toBe(LIGHTWEIGHT_FOLLOWUP_MODEL);
      expect(modelsCalled).toHaveLength(3);
      expect(modelsCalled.every((m) => m === LIGHTWEIGHT_FOLLOWUP_MODEL)).toBe(true);

      // Verify all 3 follow-ups were saved strictly as Drafts (never sent)
      const drafts = await env.DB.prepare("SELECT id, status FROM messages WHERE mailbox_id = ? AND status = 'draft'").bind(box.id).all();
      expect(drafts.results).toHaveLength(3);

      // Verify activity_logs recorded 1 doc nudge + 3 thread nudges = 4 followup.nudged entries
      const followupsFeed = await admin.get('/api/activity?filter=followups');
      expect(followupsFeed.items).toHaveLength(4);

      // Run 2 (cron invocation): must NOT duplicate the unsigned doc nudge or the 3 already-drafted threads,
      // and should pick up only the 4th remaining thread!
      const run2 = await runProactiveFollowups(env);
      expect(run2.unsignedDocumentsNudged).toBe(0);
      expect(run2.skippedDuplicates).toBeGreaterThanOrEqual(1);
      expect(run2.threadsDrafted).toBe(1);

      // Run 3: completely idempotent (0 AI calls, 0 new nudges!)
      const callsBeforeRun3 = modelsCalled.length;
      const run3 = await runProactiveFollowups(env);
      expect(run3.unsignedDocumentsNudged).toBe(0);
      expect(run3.threadsDrafted).toBe(0);
      expect(modelsCalled.length).toBe(callsBeforeRun3);
    } finally {
      (env as unknown as { AI?: Ai }).AI = prevAi;
    }
  });

  it('dismisses individual notifications and clears all notifications with strict user_id isolation and dedupe preservation', async () => {
    const admin = new Client();
    await setupInstance(admin);
    await ensureActivityTables(env.DB);

    const adminUser = await env.DB.prepare("SELECT id FROM users WHERE email = 'admin@example.com'").first<{ id: number }>();

    // Create a second user (Bob) to verify multi-tenant isolation on dismiss & clear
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
    const bobUser = await env.DB.prepare("SELECT id FROM users WHERE email = 'bob@example.com'").first<{ id: number }>();

    // Seed 3 notifications for Admin (1 with dedupe_key, 2 regular) and 1 for Bob
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB
        .prepare(
          'INSERT INTO activity_logs (id, user_id, event_type, title, description, is_read, is_dismissed, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?)',
        )
        .bind('act-a1', String(adminUser!.id), 'booking.created', 'Booking 1', 'First booking', nowIso),
      env.DB
        .prepare(
          'INSERT INTO activity_logs (id, user_id, event_type, title, description, is_read, is_dismissed, created_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?)',
        )
        .bind('act-a2', String(adminUser!.id), 'document.signed', 'Doc Signed', 'Already read', nowIso),
      env.DB
        .prepare(
          'INSERT INTO activity_logs (id, user_id, event_type, title, description, dedupe_key, is_read, is_dismissed, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)',
        )
        .bind('act-a3', String(adminUser!.id), 'followup.nudged', 'Unsigned NDA', 'Stalled >48h', 'doc:99', nowIso),
      env.DB
        .prepare(
          'INSERT INTO activity_logs (id, user_id, event_type, title, description, is_read, is_dismissed, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?)',
        )
        .bind('act-b1', String(bobUser!.id), 'booking.created', 'Bob Booking', 'Bob only', nowIso),
    ]);

    // Multi-tenant isolation: Bob cannot delete Admin's activity item
    expect(await bob.status('DELETE', '/api/activity/act-a1')).toBe(404);

    // Admin dismisses a single unread notification
    const dismissRes = await admin.del('/api/activity/act-a1');
    expect(dismissRes.ok).toBe(true);
    // Dismissing again returns 404
    expect(await admin.status('DELETE', '/api/activity/act-a1')).toBe(404);

    const afterSingle = await admin.get('/api/activity');
    expect(afterSingle.items.map((i: { id: string }) => i.id)).not.toContain('act-a1');
    expect(afterSingle.items).toHaveLength(2);
    expect(afterSingle.unreadCount).toBe(1);

    // Admin clears all notifications via DELETE /api/activity/clear
    const clearRes = await admin.del('/api/activity/clear');
    expect(clearRes.ok).toBe(true);
    expect(clearRes.cleared).toBe(2);

    const afterClear = await admin.get('/api/activity');
    expect(afterClear.items).toHaveLength(0);
    expect(afterClear.unreadCount).toBe(0);

    const unreadAfterClear = await admin.get('/api/activity/unread');
    expect(unreadAfterClear.unreadCount).toBe(0);
    expect(unreadAfterClear.latest).toHaveLength(0);

    // Deduplicated follow-up row is archived (is_dismissed = 1) so cron will NOT re-nudge it
    const dedupeRow = await env.DB.prepare('SELECT is_dismissed, is_read FROM activity_logs WHERE id = ?').bind('act-a3').first<{
      is_dismissed: number;
      is_read: number;
    }>();
    expect(dedupeRow).toEqual({ is_dismissed: 1, is_read: 1 });

    // Bob's notification was completely untouched by Admin's Clear all
    const bobFeed = await bob.get('/api/activity');
    expect(bobFeed.items).toHaveLength(1);
    expect(bobFeed.items[0].id).toBe('act-b1');
    expect(bobFeed.unreadCount).toBe(1);

    // POST /api/activity/clear also works for Bob
    const bobClear = await bob.post('/api/activity/clear', {});
    expect(bobClear.ok).toBe(true);
    expect(bobClear.cleared).toBe(1);
    expect((await bob.get('/api/activity')).items).toHaveLength(0);
  });
});
