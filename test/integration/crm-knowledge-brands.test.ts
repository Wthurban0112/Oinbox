import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { Client, deliver, email, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { ensureCrmTables } from '../../src/crm/schema';
import { ensureKnowledgeTables } from '../../src/knowledge/schema';
import { buildAiBusinessContext, rankKnowledgeSnippets } from '../../src/knowledge/service';
import type { KnowledgeSnippet } from '../../src/knowledge/types';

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

describe('Multi-Business Badges, Auto-Enriched CRM Sidebar & AI Knowledge Base', () => {
  it('saves brand label/color per mailbox, filters unified unread threads, and attaches brand badges to Activity Center', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);

    await ensureCrmTables(env.DB);
    await ensureKnowledgeTables(env.DB);

    const [box1] = await admin.get('/api/mailboxes');
    await admin.patch(`/api/mailboxes/${box1.id}/settings`, {
      brandLabel: 'Acme Corp',
      brandColor: '#10b981',
    });

    const boxesAfter = await admin.get('/api/mailboxes');
    expect(boxesAfter[0].brandLabel).toBe('Acme Corp');
    expect(boxesAfter[0].brandColor).toBe('#10b981');

    // Deliver two inbound threads, mark one read, verify ?unread=1 only returns the unread thread
    await deliver(
      email({ from: 'Alice <alice@client.test>', to: 'admin@example.com', subject: 'Unread Thread', body: 'Hello!' }),
      { from: 'alice@client.test', to: 'admin@example.com' },
    );
    await deliver(
      email({ from: 'Bob <bob@client.test>', to: 'admin@example.com', subject: 'Read Thread', body: 'Already seen.' }),
      { from: 'bob@client.test', to: 'admin@example.com' },
    );

    const allInbox = await admin.get('/api/threads?mailbox=all&view=inbox');
    expect(allInbox.threads.length).toBe(2);
    const readTarget = allInbox.threads.find((t: { subject: string }) => t.subject === 'Read Thread');
    await admin.post('/api/threads/actions', { threadIds: [readTarget.id], action: 'read' });

    const unreadOnly = await admin.get('/api/threads?mailbox=all&view=inbox&unread=1');
    expect(unreadOnly.threads.length).toBe(1);
    expect(unreadOnly.threads[0].subject).toBe('Unread Thread');

    // Verify Activity Center includes brandLabel/brandColor when a booking occurs for this mailbox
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
      mailboxId: box1.id,
      title: 'Discovery Call',
      slug: 'discovery-call',
      durationMinutes: 30,
    });
    const guest = new Client();
    const targetDay = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const { slots } = await guest.get(`/api/public/book/admin/discovery-call/slots?from=${targetDay}&to=${targetDay}`);
    await guest.post('/api/public/book/admin/discovery-call', {
      startIso: slots[0].startIso,
      guestName: 'Alice Client',
      guestEmail: 'alice@client.test',
    });

    const activity = await admin.get('/api/activity?filter=bookings');
    expect(activity.items.length).toBeGreaterThanOrEqual(1);
    expect(activity.items[0].brandLabel).toBe('Acme Corp');
    expect(activity.items[0].brandColor).toBe('#10b981');
  });

  it('auto-enriches CRM contacts with 360-degree threads, bookings, and documents and isolates tenants', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');

    // Create email thread, booking, and e-sign request for the same contact
    await deliver(
      email({
        from: 'Clara Founder <clara@venture.io>',
        to: 'admin@example.com',
        subject: 'Partnership Terms',
        body: 'Looking forward to working together.',
      }),
      { from: 'clara@venture.io', to: 'admin@example.com' },
    );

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
      title: 'Partner Kickoff',
      slug: 'partner-kickoff',
      durationMinutes: 30,
    });
    const guest = new Client();
    const targetDay = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const { slots } = await guest.get(`/api/public/book/admin/partner-kickoff/slots?from=${targetDay}&to=${targetDay}`);
    await guest.post('/api/public/book/admin/partner-kickoff', {
      startIso: slots[0].startIso,
      guestName: 'Clara Founder',
      guestEmail: 'clara@venture.io',
    });

    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'Partner NDA',
      mode: 'starter_nda',
    });
    await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Clara Founder',
      signerEmail: 'clara@venture.io',
      sendEmail: false,
    });

    // Save CRM details & private notes
    const saved = await admin.put('/api/crm/contact', {
      email: 'CLARA@VENTURE.IO',
      fullName: 'Clara Founder',
      company: 'Venture IO',
      phone: '+1 555-0199',
      tags: ['VIP', 'Enterprise'],
      privateNotes: 'Prefers concise executive summaries and annual billing.',
    });
    expect(saved.contact.email).toBe('clara@venture.io');
    expect(saved.contact.tags).toEqual(['VIP', 'Enterprise']);

    // Lookup full 360° profile
    const profile = await admin.get('/api/crm/contact?email=clara@venture.io');
    expect(profile.contact.company).toBe('Venture IO');
    expect(profile.contact.privateNotes).toContain('annual billing');
    expect(profile.history.threadCount).toBe(1);
    expect(profile.history.threads[0].subject).toBe('Partnership Terms');
    expect(profile.history.bookings.length).toBe(1);
    expect(profile.history.bookings[0].eventTitle).toBe('Partner Kickoff');
    expect(profile.history.documents.length).toBe(1);
    expect(profile.history.documents[0].status).toBe('pending');

    // Second user must NOT see admin's CRM notes, bookings, or documents
    const otherRes = await admin.post('/api/admin/users', {
      name: 'Teammate',
      email: 'team@example.com',
      password: 'Password1234!',
      role: 'member',
    });
    expect(otherRes.id).toBeTruthy();
    const other = new Client();
    await other.get('/api/auth/session');
    await other.post('/api/auth/login', { email: 'team@example.com', password: 'Password1234!' });
    await other.post('/api/account/password', { current: 'Password1234!', next: 'NewPassword1234!' });
    const otherProfile = await other.get('/api/crm/contact?email=clara@venture.io');
    expect(otherProfile.contact.privateNotes).toBe('');
    expect(otherProfile.contact.company).toBe('');
    expect(otherProfile.history.threadCount).toBe(0);
    expect(otherProfile.history.bookings.length).toBe(0);
    expect(otherProfile.history.documents.length).toBe(0);
  });

  it('ranks top-3 knowledge snippets by keyword relevance and injects snippets + CRM notes into AI prompts', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');

    // Unit test ranking directly (cap at 3 active snippets)
    const sample: KnowledgeSnippet[] = [
      { id: '1', userId: '1', mailboxId: '1', title: 'Office Hours', keywords: 'hours, schedule', content: 'Mon-Fri 9-5', isActive: true, createdAt: '2026-01-01T00:00:00Z' },
      { id: '2', userId: '1', mailboxId: '1', title: 'Pricing & Retainers', keywords: 'price, cost, quote, retainer', content: 'Standard retainer is $4,000/mo.', isActive: true, createdAt: '2026-01-02T00:00:00Z' },
      { id: '3', userId: '1', mailboxId: '1', title: 'Refund Policy', keywords: 'refund, cancel', content: '30-day money-back guarantee.', isActive: true, createdAt: '2026-01-03T00:00:00Z' },
      { id: '4', userId: '1', mailboxId: '1', title: 'Enterprise SLA', keywords: 'sla, uptime, quote', content: '99.9% uptime SLA.', isActive: true, createdAt: '2026-01-04T00:00:00Z' },
      { id: '5', userId: '1', mailboxId: '1', title: 'Paused Secret', keywords: 'price, quote', content: 'Do not inject.', isActive: false, createdAt: '2026-01-05T00:00:00Z' },
    ];
    const ranked = rankKnowledgeSnippets(sample, 'Can you send me a price quote and refund policy?', 3);
    expect(ranked.length).toBe(3);
    expect(ranked[0].id).toBe('2');
    expect(ranked.some((s) => s.id === '5')).toBe(false);

    // End-to-end API CRUD + AI prompt injection check
    const created = await admin.post(`/api/mailboxes/${box.id}/knowledge`, {
      title: 'Retainer Pricing',
      keywords: 'price, quote, retainer',
      content: 'Approved monthly retainer is $3,500/month with a 3-month minimum.',
      isActive: true,
    });
    expect(created.snippet.id).toBeTruthy();

    const paused = await admin.post(`/api/mailboxes/${box.id}/knowledge`, {
      title: 'Deprecated Discount',
      keywords: 'price, quote',
      content: '50% off coupon (inactive)',
      isActive: false,
    });
    expect(paused.snippet.isActive).toBe(false);

    const listed = await admin.get(`/api/mailboxes/${box.id}/knowledge`);
    expect(listed.snippets.length).toBe(2);

    await admin.put('/api/crm/contact', {
      email: 'lead@acme.test',
      fullName: 'Sam Lead',
      company: 'Acme Ventures',
      tags: ['VIP'],
      privateNotes: 'Met at SaaS conference; interested in Q3 kickoff.',
    });

    const contextBlock = await buildAiBusinessContext(env.DB, {
      mailboxId: box.id,
      contactEmail: 'lead@acme.test',
      queryText: 'Could you share your retainer price quote?',
    });
    expect(contextBlock).toContain('$3,500/month');
    expect(contextBlock).not.toContain('50% off coupon');
    expect(contextBlock).toContain('Met at SaaS conference');
    expect(contextBlock).toContain('VIP');

    // Verify inbound auto-drafter actually passes Knowledge Base + CRM notes in system prompt
    await admin.patch(`/api/mailboxes/${box.id}/settings`, { aiAutoDraftEnabled: true });
    let capturedSystemPrompt = '';
    const prevAi = env.AI;
    try {
      (env as unknown as { AI: Ai }).AI = makeMockAi((_model, input) => {
        const sys = String((input.messages as Array<{ content: string }>)?.[0]?.content ?? '');
        if (sys.toLowerCase().includes('prompt injection')) return { response: 'NO' };
        capturedSystemPrompt = sys;
        return { response: 'Hi Sam, our monthly retainer is $3,500/month with a 3-month minimum.' };
      });
      await deliver(
        email({
          from: 'Sam Lead <lead@acme.test>',
          to: 'admin@example.com',
          subject: 'Retainer quote?',
          body: 'Hi! What is your price for a monthly retainer?',
        }),
        { from: 'lead@acme.test', to: 'admin@example.com' },
      );
    } finally {
      (env as unknown as { AI?: Ai }).AI = prevAi;
    }

    expect(capturedSystemPrompt).toContain('$3,500/month');
    expect(capturedSystemPrompt).toContain('Met at SaaS conference');
    expect(capturedSystemPrompt).not.toContain('50% off coupon');

    // Clean up snippet via PATCH & DELETE
    await admin.patch(`/api/knowledge/${created.snippet.id}`, { title: 'Updated Retainer Pricing' });
    await admin.del(`/api/knowledge/${paused.snippet.id}`);
    const afterCleanup = await admin.get(`/api/mailboxes/${box.id}/knowledge`);
    expect(afterCleanup.snippets.length).toBe(1);
    expect(afterCleanup.snippets[0].title).toBe('Updated Retainer Pricing');
  });
});
